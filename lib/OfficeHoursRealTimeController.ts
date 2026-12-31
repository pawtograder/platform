import { Database } from "@/supabase/functions/_shared/SupabaseTypes";
import { SupabaseClient } from "@supabase/supabase-js";
import { RealtimeChannelManager } from "./RealtimeChannelManager";
import { OfficeHoursBroadcastMessage } from "@/utils/supabase/DatabaseTypes";
import { PawtograderRealTimeController, ConnectionStatus, ChannelStatus } from "./PawtograderRealTimeController";

type MessageFilter = {
  type?: OfficeHoursBroadcastMessage["type"];
  table?: string;
  help_request_id?: number;
  help_queue_id?: number;
  student_profile_id?: string;
};

type MessageCallback = (message: OfficeHoursBroadcastMessage) => void;

interface MessageSubscription {
  id: string;
  filter: MessageFilter;
  callback: MessageCallback;
}

/**
 * Controller for managing office hours realtime channels and subscriptions.
 * Handles the four main channel types from the migration:
 * - help_request:<id> (all help request details)
 * - help_request:<id>:staff (moderation and karma data)
 * - help_queue:<id> (single queue status)
 * - help_queues (all queues with assignments)
 */
export class OfficeHoursRealTimeController implements PawtograderRealTimeController {
  private _client: SupabaseClient<Database>;
  private _classId: number;
  private _profileId: string;
  private _isStaff: boolean;
  private _channelManager: RealtimeChannelManager;
  private _channelUnsubscribers: Map<string, () => void> = new Map();
  private _pendingHelpRequestChannels: Map<string, Promise<void>> = new Map();
  private _helpRequestChannelVersions: Map<number, number> = new Map();

  // Subscription management
  private _subscriptions: Map<string, MessageSubscription> = new Map();
  private _subscriptionCounter = 0;
  private _statusChangeListeners: ((status: ConnectionStatus) => void)[] = [];
  private _statusNotifyTimer?: ReturnType<typeof setTimeout>;
  private _objDebugId = `${new Date().getTime()}-${Math.random()}`;
  private _closed = false;
  private _started = false;
  private _initializationPromise: Promise<void>;

  constructor({
    client,
    classId,
    profileId,
    isStaff
  }: {
    client: SupabaseClient<Database>;
    classId: number;
    profileId: string;
    isStaff: boolean;
  }) {
    this._client = client;
    this._classId = classId;
    this._profileId = profileId;
    this._isStaff = isStaff;
    this._channelManager = RealtimeChannelManager.getInstance();

    // Start async initialization immediately
    this._initializationPromise = this._initializeGlobalChannels();
  }

  get isClosed(): boolean {
    return this._closed;
  }

  /**
   * Start the realtime controller
   * Returns true when initialization is complete
   */
  async start(): Promise<boolean> {
    if (this._started) {
      await this._initializationPromise;
      return true;
    }

    this._started = true;

    // Wait for initialization that started in constructor
    await this._initializationPromise;

    return true;
  }

  /**
   * Initialize class-scoped channels (help_queues:<class_id> and class staff channel)
   */
  private async _initializeGlobalChannels() {
    if (this._closed) {
      return;
    }

    // Session refresh is now handled by the channel manager

    // Initialize class-scoped help_queues aggregator channel
    const helpQueuesUnsubscriber = await this._channelManager.subscribe(
      `help_queues:${this._classId}`,
      this._client,
      (message: OfficeHoursBroadcastMessage) => {
        this._handleBroadcastMessage(message);
      },
      async () => {
        this._notifyStatusChange();
      }
    );

    this._channelUnsubscribers.set(`help_queues:${this._classId}`, helpQueuesUnsubscriber);

    // Initialize office-hours staff channel if user is staff
    // This channel receives broadcasts for student_karma_notes and help_request_moderation
    if (this._isStaff) {
      const staffChannelTopic = `help_queues:${this._classId}:staff`;
      const staffUnsubscriber = await this._channelManager.subscribe(
        staffChannelTopic,
        this._client,
        (message: OfficeHoursBroadcastMessage) => {
          this._handleBroadcastMessage(message);
        },
        async () => {
          this._notifyStatusChange();
        }
      );

      this._channelUnsubscribers.set(staffChannelTopic, staffUnsubscriber);
    }
  }

  /**
   * Ensure help request channels are created for a given help request
   */
  private async _ensureHelpRequestChannels(helpRequestId: number) {
    if (this._closed) {
      return;
    }

    // Create main help request channel if it doesn't exist, sharing any in-flight
    // initialization promise so concurrent callers (e.g. chat + file references mounting
    // together) don't register duplicate callbacks or overwrite the unsubscriber.
    const mainChannelName = `help_request:${helpRequestId}`;
    if (this._channelUnsubscribers.has(mainChannelName)) {
      return;
    }

    const pending = this._pendingHelpRequestChannels.get(mainChannelName);
    if (pending) {
      await pending;
      return;
    }

    const version = this._helpRequestChannelVersions.get(helpRequestId) ?? 0;

    const initPromise = (async () => {
      const mainUnsubscriber = await this._channelManager.subscribe(
        mainChannelName,
        this._client,
        (message: OfficeHoursBroadcastMessage) => {
          this._handleBroadcastMessage(message);
        },
        async () => {
          this._notifyStatusChange();
        }
      );

      if (this._closed || (this._helpRequestChannelVersions.get(helpRequestId) ?? 0) !== version) {
        mainUnsubscriber();
        return;
      }

      this._channelUnsubscribers.set(mainChannelName, mainUnsubscriber);
    })().finally(() => {
      if (this._pendingHelpRequestChannels.get(mainChannelName) === initPromise) {
        this._pendingHelpRequestChannels.delete(mainChannelName);
      }
    });

    this._pendingHelpRequestChannels.set(mainChannelName, initPromise);
    await initPromise;

    // Staff data for help requests is delivered via class:<class_id>:staff channel, which is initialized above
  }

  /**
   * Ensure help queue channel is created for a given help queue
   */
  private async _ensureHelpQueueChannel(helpQueueId: number) {
    if (this._closed) {
      return;
    }

    const channelName = `help_queue:${helpQueueId}`;
    if (!this._channelUnsubscribers.has(channelName)) {
      const unsubscriber = await this._channelManager.subscribe(
        channelName,
        this._client,
        (message: OfficeHoursBroadcastMessage) => {
          this._handleBroadcastMessage(message);
        },
        async () => {
          this._notifyStatusChange();
        }
      );

      this._channelUnsubscribers.set(channelName, unsubscriber);
    }
  }

  /**
   * Handle incoming broadcast messages and route them to relevant subscriptions
   */
  private _handleBroadcastMessage(message: OfficeHoursBroadcastMessage) {
    // Skip system messages like channel_created
    if (message.type === "channel_created" || message.type === "system") {
      return;
    }

    // Notify all relevant subscriptions
    for (const subscription of this._subscriptions.values()) {
      if (this._messageMatchesFilter(message, subscription.filter)) {
        subscription.callback(message);
      }
    }
  }

  /**
   * Check if a message matches the given filter
   */
  private _messageMatchesFilter(message: OfficeHoursBroadcastMessage, filter: MessageFilter): boolean {
    if (filter.type && message.type !== filter.type) {
      return false;
    }

    if (filter.table && message.table !== filter.table) {
      return false;
    }

    if (filter.help_request_id && message.help_request_id !== filter.help_request_id) {
      return false;
    }

    if (filter.help_queue_id && message.help_queue_id !== filter.help_queue_id) {
      return false;
    }

    if (filter.student_profile_id && message.student_profile_id !== filter.student_profile_id) {
      return false;
    }

    return true;
  }

  /**
   * Subscribe to broadcast messages with optional filtering
   */
  subscribe(filter: MessageFilter, callback: MessageCallback): () => void {
    if (this._closed) {
      throw new Error("Cannot subscribe to office hours channels after they have been closed");
    }

    const subscriptionId = `sub_${++this._subscriptionCounter}`;

    this._subscriptions.set(subscriptionId, {
      id: subscriptionId,
      filter,
      callback
    });

    // Ensure relevant channels are created based on filter (fire and forget)
    if (filter.help_request_id) {
      this._ensureHelpRequestChannels(filter.help_request_id);
    }

    if (filter.help_queue_id) {
      this._ensureHelpQueueChannel(filter.help_queue_id);
    }

    // Return unsubscribe function
    return () => {
      this._subscriptions.delete(subscriptionId);
    };
  }

  /**
   * Ensure the help request channel is created and subscribed.
   * Call this before subscribeToHelpRequest if you need to guarantee the channel is ready
   * before performing operations like refetching data.
   */
  async ensureHelpRequestChannelReady(helpRequestId: number): Promise<void> {
    if (this._closed) {
      return;
    }
    await this._ensureHelpRequestChannels(helpRequestId);
  }

  isHelpRequestChannelLeased(helpRequestId: number): boolean {
    if (this._closed) {
      return false;
    }
    return this._channelManager.isChannelLeased(`help_request:${helpRequestId}`);
  }

  /**
   * Ensure `help_request:<id>` is subscribed AND wait until its server lease is registered so
   * `safe_broadcast` is guaranteed to deliver subsequent changes.
   */
  async waitForHelpRequestChannelLease(helpRequestId: number, timeoutMs = 10_000): Promise<boolean> {
    if (this._closed) {
      return false;
    }
    await this._ensureHelpRequestChannels(helpRequestId);
    if (this._closed) {
      return false;
    }
    return this._channelManager.waitForChannelLease(`help_request:${helpRequestId}`, timeoutMs);
  }

  /**
   * Subscribe to lease activation events for `help_request:<id>` so open request views can
   * reconcile if a lease registers or recovers after a delayed/failed initial attempt.
   */
  subscribeToHelpRequestChannelLease(helpRequestId: number, callback: () => void): () => void {
    if (this._closed) {
      return () => {};
    }
    return this._channelManager.subscribeToChannelLease(`help_request:${helpRequestId}`, callback);
  }

  /**
   * Returns true if this controller currently holds (or is opening) a subscription to
   * `help_request:<helpRequestId>`.
   */
  hasHelpRequestChannel(helpRequestId: number): boolean {
    const mainChannelName = `help_request:${helpRequestId}`;
    return this._channelUnsubscribers.has(mainChannelName) || this._pendingHelpRequestChannels.has(mainChannelName);
  }

  /**
   * Tear down the per-request realtime channel (`help_request:<id>`) and drop any request-scoped
   * listener callbacks (e.g. when a previously public help request becomes private and is evicted
   * from an unauthorized student's view). Cancels any in-flight join for the same channel.
   */
  unsubscribeFromHelpRequest(helpRequestId: number): void {
    const mainChannelName = `help_request:${helpRequestId}`;
    this._helpRequestChannelVersions.set(helpRequestId, (this._helpRequestChannelVersions.get(helpRequestId) ?? 0) + 1);
    this._pendingHelpRequestChannels.delete(mainChannelName);

    const unsubscriber = this._channelUnsubscribers.get(mainChannelName);
    if (unsubscriber) {
      this._channelUnsubscribers.delete(mainChannelName);
      unsubscriber();
    }

    for (const [subId, sub] of this._subscriptions.entries()) {
      if (sub.filter.help_request_id === helpRequestId) {
        this._subscriptions.delete(subId);
      }
    }

    if (!this._closed) {
      this._notifyStatusChange();
    }
  }

  /**
   * Subscribe to all messages for a specific help request
   */
  subscribeToHelpRequest(helpRequestId: number, callback: MessageCallback): () => void {
    if (this._closed) {
      throw new Error("Cannot subscribe to office hours channels after they have been closed");
    }
    // Ensure submission channels are created (fire and forget)
    this._ensureHelpRequestChannels(helpRequestId);

    return this.subscribe({ help_request_id: helpRequestId }, callback);
  }

  /**
   * Subscribe to staff data changes for a help request
   */
  subscribeToHelpRequestStaffData(helpRequestId: number, callback: MessageCallback): () => void {
    if (!this._isStaff) {
      return () => {};
    }

    return this.subscribe(
      {
        type: "staff_data_change",
        help_request_id: helpRequestId
      },
      callback
    );
  }

  /**
   * Subscribe to help queue changes
   */
  subscribeToHelpQueue(helpQueueId: number, callback: MessageCallback): () => void {
    if (this._closed) {
      throw new Error("Cannot subscribe to office hours channels after they have been closed");
    }
    // Ensure help queue channel is created (fire and forget)
    this._ensureHelpQueueChannel(helpQueueId);

    return this.subscribe({ help_queue_id: helpQueueId }, callback);
  }

  /**
   * Subscribe to all help queues changes
   */
  subscribeToAllHelpQueues(callback: MessageCallback): () => void {
    return this.subscribe({ type: "queue_change" }, callback);
  }

  /**
   * Subscribe to messages for a specific table
   */
  subscribeToTable(table: string, callback: MessageCallback): () => void {
    return this.subscribe({ table }, callback);
  }

  /**
   * Get current connection status
   */
  getConnectionStatus(): ConnectionStatus {
    const channels: ChannelStatus[] = [];
    const managerInfo = this._channelManager.getDebugInfo();

    // Map managed channels to our status format
    for (const channelInfo of managerInfo.channels) {
      const topic = channelInfo.topic;
      let type: ChannelStatus["type"];
      let help_request_id: number | undefined;
      let help_queue_id: number | undefined;

      // Check if this channel is relevant to this controller
      if (topic === `help_queues:${this._classId}`) {
        type = "help_queues";
      } else if (topic === `help_queues:${this._classId}:staff` && this._isStaff) {
        type = "class_staff";
      } else if (topic.startsWith("help_request:") && !topic.includes(":staff")) {
        type = "help_request";
        help_request_id = parseInt(topic.split(":")[1]);
      } else if (topic.startsWith("help_queue:")) {
        type = "help_queue";
        help_queue_id = parseInt(topic.split(":")[1]);
      } else {
        continue; // Skip channels that don't belong to this controller
      }

      channels.push({
        name: topic,
        state: channelInfo.state as ChannelStatus["state"],
        type,
        help_request_id,
        help_queue_id
      });
    }

    // Calculate overall status
    const connectedCount = channels.filter((c) => c.state === "joined").length;
    const totalCount = channels.length;

    let overall: ConnectionStatus["overall"];
    if (totalCount === 0) {
      overall = "connecting";
    } else if (connectedCount === totalCount) {
      overall = "connected";
    } else if (connectedCount === 0) {
      overall = "disconnected";
    } else {
      overall = "partial";
    }

    return {
      overall,
      channels,
      lastUpdate: new Date()
    };
  }

  /**
   * Subscribe to status changes
   */
  subscribeToStatus(callback: (status: ConnectionStatus) => void): () => void {
    this._statusChangeListeners.push(callback);
    return () => {
      this._statusChangeListeners = this._statusChangeListeners.filter((l) => l !== callback);
    };
  }

  /**
   * Notify status change listeners
   */
  private _notifyStatusChange() {
    if (this._statusNotifyTimer) clearTimeout(this._statusNotifyTimer);
    this._statusNotifyTimer = setTimeout(() => {
      const status = this.getConnectionStatus();
      this._statusChangeListeners.forEach((listener) => listener(status));
      this._statusNotifyTimer = undefined;
    }, 50);
  }

  /**
   * Check if the controller is ready (channels subscribed)
   */
  get isReady(): boolean {
    const status = this.getConnectionStatus();
    return status.overall === "connected";
  }

  /**
   * Wait for channels to be ready
   */
  async waitForReady(): Promise<void> {
    return new Promise((resolve) => {
      const checkReady = () => {
        if (this.isReady) {
          resolve();
        } else {
          setTimeout(checkReady, 100);
        }
      };
      checkReady();
    });
  }

  /**
   * Clean up channels and subscriptions
   */
  close() {
    if (this._statusNotifyTimer) clearTimeout(this._statusNotifyTimer);
    this._closed = true;
    this._subscriptions.clear();
    this._statusChangeListeners = [];
    this._pendingHelpRequestChannels.clear();
    this._helpRequestChannelVersions.clear();

    // Unsubscribe from all channels using the stored unsubscribe functions
    for (const unsubscriber of this._channelUnsubscribers.values()) {
      unsubscriber();
    }
    this._channelUnsubscribers.clear();

    this._started = false;
  }

  /**
   * Get debug info about current state
   */
  getDebugInfo() {
    return {
      classId: this._classId,
      profileId: this._profileId,
      isStaff: this._isStaff,
      started: this._started,
      closed: this._closed,
      channelUnsubscribers: Array.from(this._channelUnsubscribers.keys()),
      subscriptionCount: this._subscriptions.size,
      subscriptions: Array.from(this._subscriptions.values()).map((sub) => ({
        id: sub.id,
        filter: sub.filter
      })),
      channelManagerInfo: this._channelManager.getDebugInfo()
    };
  }
}
