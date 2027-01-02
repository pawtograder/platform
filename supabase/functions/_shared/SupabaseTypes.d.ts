export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

/**
 * Privacy brand from lib/bugReport/privacy.ts, added by scripts/bugReport/brandPiiColumns.ts. An
 * optional phantom property, so a branded value stays assignable to and from its plain type; the
 * pii-render lint rule reads it through the type checker. Null and undefined are never branded.
 */
export type Pii<K extends "name" | "email" | "handle" | "grade" | "free_text", T> = T extends null | undefined
  ? T
  : T & { readonly __pii?: K };

export type Database = {
  pgmq_public: {
    Tables: {
      [_ in never]: never;
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      archive: {
        Args: { message_id: number; queue_name: string };
        Returns: boolean;
      };
      claim_org_slot_and_read: {
        Args: {
          global_cap: number;
          holder: string;
          lease_ttl_seconds: number;
          max_per_org: number;
          n: number;
          pin_org?: string;
          queue_name: string;
          sleep_seconds: number;
        };
        Returns: Database["pgmq_public"]["CompositeTypes"]["org_slot_row"][];
        SetofOptions: {
          from: "*";
          to: "org_slot_row";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      delete: {
        Args: { message_id: number; queue_name: string };
        Returns: boolean;
      };
      exam_worker_ack: {
        Args: { p_msg_id: number; p_read_ct: number };
        Returns: string;
      };
      exam_worker_requeue: {
        Args: {
          p_delay: number;
          p_message: Json;
          p_msg_id: number;
          p_read_ct: number;
        };
        Returns: string;
      };
      handout_worker_ack: {
        Args: { p_msg_id: number; p_read_ct: number };
        Returns: string;
      };
      handout_worker_dead_letter: {
        Args: { p_message: Json; p_msg_id: number; p_read_ct: number };
        Returns: string;
      };
      handout_worker_requeue: {
        Args: {
          p_delay: number;
          p_message: Json;
          p_msg_id: number;
          p_read_ct: number;
        };
        Returns: string;
      };
      pop: {
        Args: { queue_name: string };
        Returns: unknown[];
        SetofOptions: {
          from: "*";
          to: "message_record";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      read: {
        Args: { n: number; queue_name: string; sleep_seconds: number };
        Returns: unknown[];
        SetofOptions: {
          from: "*";
          to: "message_record";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      release_org_slot: {
        Args: { holder: string; queue_name: string };
        Returns: undefined;
      };
      renew_org_slot: {
        Args: { holder: string; lease_ttl_seconds: number; queue_name: string };
        Returns: boolean;
      };
      seed_worker_ack: {
        Args: { p_msg_id: number; p_read_ct: number };
        Returns: string;
      };
      seed_worker_dead_letter: {
        Args: {
          p_error: string;
          p_message: Json;
          p_msg_id: number;
          p_read_ct: number;
        };
        Returns: string;
      };
      seed_worker_read: {
        Args: { p_qty: number; p_vt: number };
        Returns: unknown[];
        SetofOptions: {
          from: "*";
          to: "message_record";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      seed_worker_requeue: {
        Args: {
          p_delay: number;
          p_message: Json;
          p_msg_id: number;
          p_read_ct: number;
        };
        Returns: string;
      };
      seed_worker_set_vt: {
        Args: { p_msg_id: number; p_read_ct: number; p_vt: number };
        Returns: boolean;
      };
      send: {
        Args: { message: Json; queue_name: string; sleep_seconds?: number };
        Returns: number[];
      };
      send_batch: {
        Args: { messages: Json[]; queue_name: string; sleep_seconds?: number };
        Returns: number[];
      };
      set_vt_if_claimed: {
        Args: {
          msg_id: number;
          queue_name: string;
          read_ct: number;
          vt: number;
        };
        Returns: boolean;
      };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      org_slot_row: {
        status: string | null;
        org: string | null;
        msg_id: number | null;
        read_ct: number | null;
        enqueued_at: string | null;
        vt: string | null;
        message: Json | null;
      };
    };
  };
  public: {
    Tables: {
      ai_help_feedback: {
        Row: {
          class_id: number;
          comment: Pii<"free_text", string> | null;
          context_type: string;
          created_at: string;
          id: string;
          rating: string;
          resource_id: number;
          user_id: string;
        };
        Insert: {
          class_id: number;
          comment?: string | null;
          context_type: string;
          created_at?: string;
          id?: string;
          rating: string;
          resource_id: number;
          user_id: string;
        };
        Update: {
          class_id?: number;
          comment?: string | null;
          context_type?: string;
          created_at?: string;
          id?: string;
          rating?: string;
          resource_id?: number;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "ai_help_feedback_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      api_gateway_calls: {
        Row: {
          class_id: number | null;
          created_at: string;
          debug_id: string | null;
          id: number;
          latency_ms: number | null;
          message_processed_at: string | null;
          method: Database["public"]["Enums"]["github_async_method"];
          status_code: number;
        };
        Insert: {
          class_id?: number | null;
          created_at?: string;
          debug_id?: string | null;
          id?: number;
          latency_ms?: number | null;
          message_processed_at?: string | null;
          method: Database["public"]["Enums"]["github_async_method"];
          status_code: number;
        };
        Update: {
          class_id?: number | null;
          created_at?: string;
          debug_id?: string | null;
          id?: number;
          latency_ms?: number | null;
          message_processed_at?: string | null;
          method?: Database["public"]["Enums"]["github_async_method"];
          status_code?: number;
        };
        Relationships: [
          {
            foreignKeyName: "api_gateway_calls_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      api_tokens: {
        Row: {
          created_at: string;
          expires_at: string;
          id: string;
          last_used_at: string | null;
          name: Pii<"free_text", string>;
          revoked_at: string | null;
          scopes: string[];
          token_id: string;
          user_id: string;
        };
        Insert: {
          created_at?: string;
          expires_at: string;
          id?: string;
          last_used_at?: string | null;
          name: string;
          revoked_at?: string | null;
          scopes?: string[];
          token_id: string;
          user_id: string;
        };
        Update: {
          created_at?: string;
          expires_at?: string;
          id?: string;
          last_used_at?: string | null;
          name?: string;
          revoked_at?: string | null;
          scopes?: string[];
          token_id?: string;
          user_id?: string;
        };
        Relationships: [];
      };
      assignment_dashboard_views: {
        Row: {
          assignment_id: number;
          class_id: number;
          config: Json;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          config: Json;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          config?: Json;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_dashboard_views_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_dashboard_views_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_dashboard_views_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_dashboard_views_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_dashboard_views_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_dashboard_views_updated_by_fkey";
            columns: ["updated_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_dashboard_views_updated_by_fkey";
            columns: ["updated_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      assignment_due_date_exceptions: {
        Row: {
          assignment_group_id: number | null;
          assignment_id: number;
          class_id: number | null;
          created_at: string;
          creator_id: string;
          hours: Pii<"grade", number>;
          id: number;
          is_early_finalization: boolean;
          minutes: Pii<"grade", number>;
          note: Pii<"free_text", string> | null;
          student_id: string | null;
          tokens_consumed: Pii<"grade", number>;
          updated_at: string;
        };
        Insert: {
          assignment_group_id?: number | null;
          assignment_id: number;
          class_id?: number | null;
          created_at?: string;
          creator_id: string;
          hours: number;
          id?: number;
          is_early_finalization?: boolean;
          minutes?: number;
          note?: string | null;
          student_id?: string | null;
          tokens_consumed?: number;
          updated_at?: string;
        };
        Update: {
          assignment_group_id?: number | null;
          assignment_id?: number;
          class_id?: number | null;
          created_at?: string;
          creator_id?: string;
          hours?: number;
          id?: number;
          is_early_finalization?: boolean;
          minutes?: number;
          note?: string | null;
          student_id?: string | null;
          tokens_consumed?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_late_exception_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_late_exception_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_late_exception_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_late_exception_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_late_exception_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_late_exception_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_late_exception_instructor_id_fkey";
            columns: ["creator_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_late_exception_instructor_id_fkey";
            columns: ["creator_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_late_exception_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_late_exception_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      assignment_grading_policies: {
        Row: {
          assignee_pool: string;
          assignment_id: number;
          class_id: number;
          created_at: string;
          enabled: boolean;
          exclude_from_reminders: boolean;
          grader_subset_profile_ids: string[];
          last_assigned_count: number;
          last_error: Pii<"free_text", string> | null;
          last_run_at: string | null;
          last_unassigned_count: number;
          next_check_at: string | null;
          profile_id: number | null;
          review_due_hours: number;
          updated_at: string;
        };
        Insert: {
          assignee_pool?: string;
          assignment_id: number;
          class_id: number;
          created_at?: string;
          enabled?: boolean;
          exclude_from_reminders?: boolean;
          grader_subset_profile_ids?: string[];
          last_assigned_count?: number;
          last_error?: string | null;
          last_run_at?: string | null;
          last_unassigned_count?: number;
          next_check_at?: string | null;
          profile_id?: number | null;
          review_due_hours?: number;
          updated_at?: string;
        };
        Update: {
          assignee_pool?: string;
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          enabled?: boolean;
          exclude_from_reminders?: boolean;
          grader_subset_profile_ids?: string[];
          last_assigned_count?: number;
          last_error?: string | null;
          last_run_at?: string | null;
          last_unassigned_count?: number;
          next_check_at?: string | null;
          profile_id?: number | null;
          review_due_hours?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_grading_policies_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_grading_policies_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_grading_policies_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_grading_policies_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_grading_policies_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_grading_policies_profile_fkey";
            columns: ["profile_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "course_grading_profiles";
            referencedColumns: ["id", "class_id"];
          }
        ];
      };
      assignment_group_archive_snapshots: {
        Row: {
          actor_user_id: string | null;
          archived_at: string;
          archived_reason: string;
          assignment_group_id: number;
          assignment_id: number;
          class_id: number;
          created_at: string;
          former_member_profile_ids: string[];
        };
        Insert: {
          actor_user_id?: string | null;
          archived_at?: string;
          archived_reason: string;
          assignment_group_id: number;
          assignment_id: number;
          class_id: number;
          created_at?: string;
          former_member_profile_ids?: string[];
        };
        Update: {
          actor_user_id?: string | null;
          archived_at?: string;
          archived_reason?: string;
          assignment_group_id?: number;
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          former_member_profile_ids?: string[];
        };
        Relationships: [
          {
            foreignKeyName: "assignment_group_archive_snapshots_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: true;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_archive_snapshots_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_archive_snapshots_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_archive_snapshots_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_archive_snapshots_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_group_archive_snapshots_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      assignment_group_invitations: {
        Row: {
          assignment_group_id: number;
          class_id: number;
          created_at: string;
          id: number;
          invitee: string;
          inviter: string;
        };
        Insert: {
          assignment_group_id: number;
          class_id: number;
          created_at?: string;
          id?: number;
          invitee?: string;
          inviter?: string;
        };
        Update: {
          assignment_group_id?: number;
          class_id?: number;
          created_at?: string;
          id?: number;
          invitee?: string;
          inviter?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_group_invitation_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_invitation_invitee_fkey";
            columns: ["invitee"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_invitation_invitee_fkey";
            columns: ["invitee"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_group_invitation_inviter_fkey";
            columns: ["inviter"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_invitation_inviter_fkey";
            columns: ["inviter"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_group_invitations_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      assignment_group_join_request: {
        Row: {
          assignment_group_id: number;
          assignment_id: number;
          class_id: number;
          created_at: string;
          decided_at: string | null;
          decision_maker: string | null;
          id: number;
          profile_id: string;
          status: Database["public"]["Enums"]["assignment_group_join_status"];
        };
        Insert: {
          assignment_group_id: number;
          assignment_id: number;
          class_id: number;
          created_at?: string;
          decided_at?: string | null;
          decision_maker?: string | null;
          id?: number;
          profile_id: string;
          status?: Database["public"]["Enums"]["assignment_group_join_status"];
        };
        Update: {
          assignment_group_id?: number;
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          decided_at?: string | null;
          decision_maker?: string | null;
          id?: number;
          profile_id?: string;
          status?: Database["public"]["Enums"]["assignment_group_join_status"];
        };
        Relationships: [
          {
            foreignKeyName: "assignment_group_join_request_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_decision_maker_fkey";
            columns: ["decision_maker"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_decision_maker_fkey";
            columns: ["decision_maker"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_profile_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_profile_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "assignment_group_join_request_profile_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          }
        ];
      };
      assignment_group_transitions: {
        Row: {
          actor_profile_id: string | null;
          actor_user_id: string;
          affected_profile_ids: string[];
          assignment_id: number;
          class_id: number;
          client_transition_id: string | null;
          created_at: string;
          id: number;
          options: Pii<"free_text", Json>;
          request_fingerprint: string | null;
          snapshot_members: Pii<"free_text", Json>;
          source_group_ids: number[];
          target_group_ids: number[];
          transition_type: string;
        };
        Insert: {
          actor_profile_id?: string | null;
          actor_user_id: string;
          affected_profile_ids?: string[];
          assignment_id: number;
          class_id: number;
          client_transition_id?: string | null;
          created_at?: string;
          id?: number;
          options?: Json;
          request_fingerprint?: string | null;
          snapshot_members?: Json;
          source_group_ids?: number[];
          target_group_ids?: number[];
          transition_type: string;
        };
        Update: {
          actor_profile_id?: string | null;
          actor_user_id?: string;
          affected_profile_ids?: string[];
          assignment_id?: number;
          class_id?: number;
          client_transition_id?: string | null;
          created_at?: string;
          id?: number;
          options?: Json;
          request_fingerprint?: string | null;
          snapshot_members?: Json;
          source_group_ids?: number[];
          target_group_ids?: number[];
          transition_type?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_group_transitions_actor_profile_id_fkey";
            columns: ["actor_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_transitions_actor_profile_id_fkey";
            columns: ["actor_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_group_transitions_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_transitions_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_transitions_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_group_transitions_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_group_transitions_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      assignment_groups: {
        Row: {
          archived_at: string | null;
          archived_reason: string | null;
          assignment_id: number;
          class_id: number;
          created_at: string;
          id: number;
          mentor_profile_id: string | null;
          name: Pii<"free_text", string>;
          repo_slug: Pii<"free_text", string>;
        };
        Insert: {
          archived_at?: string | null;
          archived_reason?: string | null;
          assignment_id: number;
          class_id: number;
          created_at?: string;
          id?: number;
          mentor_profile_id?: string | null;
          name: string;
          repo_slug?: string;
        };
        Update: {
          archived_at?: string | null;
          archived_reason?: string | null;
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          id?: number;
          mentor_profile_id?: string | null;
          name?: string;
          repo_slug?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_groups_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_groups_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_mentor_profile_id_fkey";
            columns: ["mentor_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_mentor_profile_id_fkey";
            columns: ["mentor_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      assignment_groups_members: {
        Row: {
          added_by: string | null;
          added_by_user_id: string | null;
          assignment_group_id: number;
          assignment_id: number;
          class_id: number;
          created_at: string;
          id: number;
          profile_id: string;
        };
        Insert: {
          added_by?: string | null;
          added_by_user_id?: string | null;
          assignment_group_id: number;
          assignment_id: number;
          class_id: number;
          created_at?: string;
          id?: number;
          profile_id?: string;
        };
        Update: {
          added_by?: string | null;
          added_by_user_id?: string | null;
          assignment_group_id?: number;
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          id?: number;
          profile_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_groups_members_added_by_fkey";
            columns: ["added_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_members_added_by_fkey";
            columns: ["added_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_groups_members_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_members_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_members_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_members_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_members_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_groups_members_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_members_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_groups_members_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_groups_members_profile_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "assignment_groups_members_profile_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "assignment_groups_members_profile_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          }
        ];
      };
      assignment_handout_commits: {
        Row: {
          assignment_id: number;
          author: Pii<"name", string> | null;
          class_id: number | null;
          created_at: string;
          id: number;
          message: Pii<"free_text", string>;
          sha: string;
        };
        Insert: {
          assignment_id: number;
          author?: string | null;
          class_id?: number | null;
          created_at?: string;
          id?: number;
          message: string;
          sha: string;
        };
        Update: {
          assignment_id?: number;
          author?: string | null;
          class_id?: number | null;
          created_at?: string;
          id?: number;
          message?: string;
          sha?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_handout_commit_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_handout_commit_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_handout_commit_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_handout_commit_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_handout_commits_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      assignment_handout_file_hashes: {
        Row: {
          assignment_id: number;
          class_id: number;
          combined_hash: string;
          created_at: string;
          file_hashes: Json;
          id: number;
          sha: string;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          combined_hash: string;
          created_at?: string;
          file_hashes?: Json;
          id?: number;
          sha: string;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          combined_hash?: string;
          created_at?: string;
          file_hashes?: Json;
          id?: number;
          sha?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_handout_file_hashes_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_handout_file_hashes_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_handout_file_hashes_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_handout_file_hashes_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_handout_file_hashes_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      assignment_leaderboard: {
        Row: {
          assignment_id: number;
          autograder_score: Pii<"grade", number>;
          class_id: number;
          created_at: string;
          id: number;
          max_score: number;
          public_profile_id: string;
          submission_id: number | null;
          updated_at: string;
        };
        Insert: {
          assignment_id: number;
          autograder_score?: number;
          class_id: number;
          created_at?: string;
          id?: number;
          max_score?: number;
          public_profile_id: string;
          submission_id?: number | null;
          updated_at?: string;
        };
        Update: {
          assignment_id?: number;
          autograder_score?: number;
          class_id?: number;
          created_at?: string;
          id?: number;
          max_score?: number;
          public_profile_id?: string;
          submission_id?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_leaderboard_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_public_profile_id_fkey";
            columns: ["public_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_public_profile_id_fkey";
            columns: ["public_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_leaderboard_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "assignment_leaderboard_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      assignment_repo_setup: {
        Row: {
          assignment_id: number;
          attempts: number;
          claim_token: string | null;
          claimed_by: string | null;
          claimed_until: string | null;
          class_id: number;
          completed_at: string | null;
          created_at: string;
          failures: number;
          generation: number;
          id: number;
          kind: Database["public"]["Enums"]["assignment_repo_kind"];
          last_attempt_at: string | null;
          last_error: Pii<"free_text", string> | null;
          last_error_at: string | null;
          log_id: number | null;
          managed_repo_full_name: string | null;
          repo_full_name: string | null;
          started_at: string | null;
          state: Database["public"]["Enums"]["assignment_repo_setup_state"];
          updated_at: string;
        };
        Insert: {
          assignment_id: number;
          attempts?: number;
          claim_token?: string | null;
          claimed_by?: string | null;
          claimed_until?: string | null;
          class_id: number;
          completed_at?: string | null;
          created_at?: string;
          failures?: number;
          generation?: number;
          id?: never;
          kind: Database["public"]["Enums"]["assignment_repo_kind"];
          last_attempt_at?: string | null;
          last_error?: string | null;
          last_error_at?: string | null;
          log_id?: number | null;
          managed_repo_full_name?: string | null;
          repo_full_name?: string | null;
          started_at?: string | null;
          state?: Database["public"]["Enums"]["assignment_repo_setup_state"];
          updated_at?: string;
        };
        Update: {
          assignment_id?: number;
          attempts?: number;
          claim_token?: string | null;
          claimed_by?: string | null;
          claimed_until?: string | null;
          class_id?: number;
          completed_at?: string | null;
          created_at?: string;
          failures?: number;
          generation?: number;
          id?: never;
          kind?: Database["public"]["Enums"]["assignment_repo_kind"];
          last_attempt_at?: string | null;
          last_error?: string | null;
          last_error_at?: string | null;
          log_id?: number | null;
          managed_repo_full_name?: string | null;
          repo_full_name?: string | null;
          started_at?: string | null;
          state?: Database["public"]["Enums"]["assignment_repo_setup_state"];
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_repo_setup_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_repo_setup_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_repo_setup_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignment_repo_setup_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "assignment_repo_setup_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      assignment_self_review_settings: {
        Row: {
          allow_early: boolean | null;
          class_id: number;
          deadline_offset: number | null;
          enabled: boolean;
          id: number;
          release_at: string | null;
        };
        Insert: {
          allow_early?: boolean | null;
          class_id: number;
          deadline_offset?: number | null;
          enabled?: boolean;
          id?: number;
          release_at?: string | null;
        };
        Update: {
          allow_early?: boolean | null;
          class_id?: number;
          deadline_offset?: number | null;
          enabled?: boolean;
          id?: number;
          release_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "self_review_settings_class_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      assignments: {
        Row: {
          allow_not_graded_submissions: boolean;
          allow_student_formed_groups: boolean | null;
          archived_at: string | null;
          assignment_type: Database["public"]["Enums"]["assignment_type"];
          autograder_points: number | null;
          class_id: number;
          created_at: string;
          description: string | null;
          due_date: string;
          enable_repo_analytics: boolean;
          git_provider: string;
          gradebook_column_id: number | null;
          grader_pseudonymous_mode: boolean;
          grading_rubric_id: number | null;
          group_config: Database["public"]["Enums"]["assignment_group_mode"];
          group_formation_deadline: string | null;
          handout_url: string | null;
          has_autograder: boolean;
          has_handgrader: boolean;
          id: number;
          latest_template_sha: string | null;
          max_group_size: number | null;
          max_late_tokens: number;
          meta_grading_rubric_id: number | null;
          min_group_size: number | null;
          minutes_due_after_lab: number | null;
          permit_empty_submissions: boolean;
          pr_branch_convention: string | null;
          pr_identification: Database["public"]["Enums"]["pr_identification_mode"];
          protect_block_force_push: boolean;
          protect_require_pull_request: boolean;
          protect_required_reviewers: number;
          regrade_deadline: string | null;
          release_date: string | null;
          repo_mode: Database["public"]["Enums"]["assignment_repo_mode"];
          require_pr_open: boolean;
          require_tokens_before_due_date: boolean;
          self_review_rubric_id: number | null;
          self_review_setting_id: number;
          show_leaderboard: boolean;
          skip_repo_setup: boolean;
          slug: string | null;
          source_assignment_id: number | null;
          student_repo_prefix: string | null;
          submission_mode: Database["public"]["Enums"]["submission_mode"];
          suggested_due_date: string | null;
          template_repo: string | null;
          title: string;
          total_points: number | null;
          updated_at: string;
          upstream_base_branch: string;
          upstream_repo: string | null;
        };
        Insert: {
          allow_not_graded_submissions?: boolean;
          allow_student_formed_groups?: boolean | null;
          archived_at?: string | null;
          assignment_type?: Database["public"]["Enums"]["assignment_type"];
          autograder_points?: number | null;
          class_id: number;
          created_at?: string;
          description?: string | null;
          due_date: string;
          enable_repo_analytics?: boolean;
          git_provider?: string;
          gradebook_column_id?: number | null;
          grader_pseudonymous_mode?: boolean;
          grading_rubric_id?: number | null;
          group_config: Database["public"]["Enums"]["assignment_group_mode"];
          group_formation_deadline?: string | null;
          handout_url?: string | null;
          has_autograder?: boolean;
          has_handgrader?: boolean;
          id?: number;
          latest_template_sha?: string | null;
          max_group_size?: number | null;
          max_late_tokens?: number;
          meta_grading_rubric_id?: number | null;
          min_group_size?: number | null;
          minutes_due_after_lab?: number | null;
          permit_empty_submissions?: boolean;
          pr_branch_convention?: string | null;
          pr_identification?: Database["public"]["Enums"]["pr_identification_mode"];
          protect_block_force_push?: boolean;
          protect_require_pull_request?: boolean;
          protect_required_reviewers?: number;
          regrade_deadline?: string | null;
          release_date?: string | null;
          repo_mode?: Database["public"]["Enums"]["assignment_repo_mode"];
          require_pr_open?: boolean;
          require_tokens_before_due_date?: boolean;
          self_review_rubric_id?: number | null;
          self_review_setting_id: number;
          show_leaderboard?: boolean;
          skip_repo_setup?: boolean;
          slug?: string | null;
          source_assignment_id?: number | null;
          student_repo_prefix?: string | null;
          submission_mode?: Database["public"]["Enums"]["submission_mode"];
          suggested_due_date?: string | null;
          template_repo?: string | null;
          title: string;
          total_points?: number | null;
          updated_at?: string;
          upstream_base_branch?: string;
          upstream_repo?: string | null;
        };
        Update: {
          allow_not_graded_submissions?: boolean;
          allow_student_formed_groups?: boolean | null;
          archived_at?: string | null;
          assignment_type?: Database["public"]["Enums"]["assignment_type"];
          autograder_points?: number | null;
          class_id?: number;
          created_at?: string;
          description?: string | null;
          due_date?: string;
          enable_repo_analytics?: boolean;
          git_provider?: string;
          gradebook_column_id?: number | null;
          grader_pseudonymous_mode?: boolean;
          grading_rubric_id?: number | null;
          group_config?: Database["public"]["Enums"]["assignment_group_mode"];
          group_formation_deadline?: string | null;
          handout_url?: string | null;
          has_autograder?: boolean;
          has_handgrader?: boolean;
          id?: number;
          latest_template_sha?: string | null;
          max_group_size?: number | null;
          max_late_tokens?: number;
          meta_grading_rubric_id?: number | null;
          min_group_size?: number | null;
          minutes_due_after_lab?: number | null;
          permit_empty_submissions?: boolean;
          pr_branch_convention?: string | null;
          pr_identification?: Database["public"]["Enums"]["pr_identification_mode"];
          protect_block_force_push?: boolean;
          protect_require_pull_request?: boolean;
          protect_required_reviewers?: number;
          regrade_deadline?: string | null;
          release_date?: string | null;
          repo_mode?: Database["public"]["Enums"]["assignment_repo_mode"];
          require_pr_open?: boolean;
          require_tokens_before_due_date?: boolean;
          self_review_rubric_id?: number | null;
          self_review_setting_id?: number;
          show_leaderboard?: boolean;
          skip_repo_setup?: boolean;
          slug?: string | null;
          source_assignment_id?: number | null;
          student_repo_prefix?: string | null;
          submission_mode?: Database["public"]["Enums"]["submission_mode"];
          suggested_due_date?: string | null;
          template_repo?: string | null;
          title?: string;
          total_points?: number | null;
          updated_at?: string;
          upstream_base_branch?: string;
          upstream_repo?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "assignments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_meta_grading_rubric_id_fkey";
            columns: ["meta_grading_rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_rubric_id_fkey";
            columns: ["grading_rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_self_review_rubric_id_fkey";
            columns: ["self_review_rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_self_review_setting_fkey";
            columns: ["self_review_setting_id"];
            isOneToOne: false;
            referencedRelation: "assignment_self_review_settings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_source_assignment_id_fkey";
            columns: ["source_assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_source_assignment_id_fkey";
            columns: ["source_assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_source_assignment_id_fkey";
            columns: ["source_assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_source_assignment_id_fkey";
            columns: ["source_assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          }
        ];
      };
      async_worker_dlq_messages: {
        Row: {
          class_id: number | null;
          created_at: string;
          debug_id: string | null;
          envelope: Pii<"free_text", Json>;
          error_message: Pii<"free_text", string> | null;
          error_type: string | null;
          id: number;
          last_error_context: Pii<"free_text", Json> | null;
          log_id: number | null;
          method: Database["public"]["Enums"]["github_async_method"];
          original_msg_id: number | null;
          retry_count: number;
        };
        Insert: {
          class_id?: number | null;
          created_at?: string;
          debug_id?: string | null;
          envelope: Json;
          error_message?: string | null;
          error_type?: string | null;
          id?: number;
          last_error_context?: Json | null;
          log_id?: number | null;
          method: Database["public"]["Enums"]["github_async_method"];
          original_msg_id?: number | null;
          retry_count: number;
        };
        Update: {
          class_id?: number | null;
          created_at?: string;
          debug_id?: string | null;
          envelope?: Json;
          error_message?: string | null;
          error_type?: string | null;
          id?: number;
          last_error_context?: Json | null;
          log_id?: number | null;
          method?: Database["public"]["Enums"]["github_async_method"];
          original_msg_id?: number | null;
          retry_count?: number;
        };
        Relationships: [
          {
            foreignKeyName: "async_worker_dlq_messages_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      async_worker_slots: {
        Row: {
          claimed_at: string | null;
          expires_at: string;
          holder: string | null;
          org: string | null;
          queue_name: string;
          slot: number;
        };
        Insert: {
          claimed_at?: string | null;
          expires_at?: string;
          holder?: string | null;
          org?: string | null;
          queue_name: string;
          slot: number;
        };
        Update: {
          claimed_at?: string | null;
          expires_at?: string;
          holder?: string | null;
          org?: string | null;
          queue_name?: string;
          slot?: number;
        };
        Relationships: [];
      };
      audit: {
        Row: {
          class_id: number;
          created_at: string;
          id: number;
          ip_addr: Pii<"handle", string> | null;
          new: Pii<"free_text", Json> | null;
          old: Pii<"free_text", Json> | null;
          table: string;
          user_id: string | null;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          id?: number;
          ip_addr?: string | null;
          new?: Json | null;
          old?: Json | null;
          table: string;
          user_id?: string | null;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          id?: number;
          ip_addr?: string | null;
          new?: Json | null;
          old?: Json | null;
          table?: string;
          user_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "audit_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      audit_legacy: {
        Row: {
          class_id: number;
          created_at: string;
          id: number;
          ip_addr: Pii<"handle", string> | null;
          new: Pii<"free_text", Json> | null;
          old: Pii<"free_text", Json> | null;
          table: string;
          user_id: string | null;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          id?: number;
          ip_addr?: string | null;
          new?: Json | null;
          old?: Json | null;
          table: string;
          user_id?: string | null;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          id?: number;
          ip_addr?: string | null;
          new?: Json | null;
          old?: Json | null;
          table?: string;
          user_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "audit_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      auto_assign_review_tombstones: {
        Row: {
          assignment_id: number;
          class_id: number;
          rubric_id: number;
          submission_id: number;
          suppressed_at: string;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          rubric_id: number;
          submission_id: number;
          suppressed_at?: string;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          rubric_id?: number;
          submission_id?: number;
          suppressed_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "auto_assign_review_tombstones_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_rubric_id_fkey";
            columns: ["rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "auto_assign_review_tombstones_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      auto_assigned_review_assignments: {
        Row: {
          class_id: number;
          created_at: string;
          review_assignment_id: number;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          review_assignment_id: number;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          review_assignment_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "auto_assigned_review_assignments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "auto_assigned_review_assignments_review_assignment_id_fkey";
            columns: ["review_assignment_id"];
            isOneToOne: true;
            referencedRelation: "review_assignments";
            referencedColumns: ["id"];
          }
        ];
      };
      autograder: {
        Row: {
          class_id: number | null;
          config: Json | null;
          config_revision: number;
          created_at: string;
          grader_commit_sha: string | null;
          grader_repo: string | null;
          id: number;
          latest_autograder_sha: string | null;
          max_submissions_count: number | null;
          max_submissions_period_secs: number | null;
          workflow_sha: string | null;
        };
        Insert: {
          class_id?: number | null;
          config?: Json | null;
          config_revision?: number;
          created_at?: string;
          grader_commit_sha?: string | null;
          grader_repo?: string | null;
          id: number;
          latest_autograder_sha?: string | null;
          max_submissions_count?: number | null;
          max_submissions_period_secs?: number | null;
          workflow_sha?: string | null;
        };
        Update: {
          class_id?: number | null;
          config?: Json | null;
          config_revision?: number;
          created_at?: string;
          grader_commit_sha?: string | null;
          grader_repo?: string | null;
          id?: number;
          latest_autograder_sha?: string | null;
          max_submissions_count?: number | null;
          max_submissions_period_secs?: number | null;
          workflow_sha?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "autograder_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_configs_id_fkey";
            columns: ["id"];
            isOneToOne: true;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_configs_id_fkey";
            columns: ["id"];
            isOneToOne: true;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_configs_id_fkey";
            columns: ["id"];
            isOneToOne: true;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_configs_id_fkey";
            columns: ["id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          }
        ];
      };
      autograder_commits: {
        Row: {
          author: Pii<"name", string> | null;
          autograder_id: number;
          class_id: number;
          created_at: string;
          id: number;
          message: Pii<"free_text", string>;
          ref: string;
          sha: string;
        };
        Insert: {
          author?: string | null;
          autograder_id: number;
          class_id: number;
          created_at?: string;
          id?: number;
          message: string;
          ref: string;
          sha: string;
        };
        Update: {
          author?: string | null;
          autograder_id?: number;
          class_id?: number;
          created_at?: string;
          id?: number;
          message?: string;
          ref?: string;
          sha?: string;
        };
        Relationships: [
          {
            foreignKeyName: "autograder_commits_assignment_id_fkey";
            columns: ["autograder_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "autograder_commits_assignment_id_fkey";
            columns: ["autograder_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "autograder_commits_assignment_id_fkey";
            columns: ["autograder_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "autograder_commits_assignment_id_fkey";
            columns: ["autograder_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "autograder_commits_autograder_id_fkey";
            columns: ["autograder_id"];
            isOneToOne: false;
            referencedRelation: "autograder";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "autograder_commits_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "autograder_commits_class_id_fkey1";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      autograder_regression_test: {
        Row: {
          autograder_id: number;
          created_at: string;
          id: number;
          repository: Pii<"handle", string>;
        };
        Insert: {
          autograder_id: number;
          created_at?: string;
          id?: number;
          repository: string;
        };
        Update: {
          autograder_id?: number;
          created_at?: string;
          id?: number;
          repository?: string;
        };
        Relationships: [
          {
            foreignKeyName: "autograder_regression_test_autograder_id_fkey";
            columns: ["autograder_id"];
            isOneToOne: false;
            referencedRelation: "autograder";
            referencedColumns: ["id"];
          }
        ];
      };
      bug_report_retention_purges: {
        Row: {
          class_id: number;
          first_purged_at: string;
          last_feedback_deleted: number;
          last_purged_at: string;
          last_replays_deleted: number;
          total_feedback_deleted: number;
          total_replays_deleted: number;
        };
        Insert: {
          class_id: number;
          first_purged_at?: string;
          last_feedback_deleted?: number;
          last_purged_at?: string;
          last_replays_deleted?: number;
          total_feedback_deleted?: number;
          total_replays_deleted?: number;
        };
        Update: {
          class_id?: number;
          first_purged_at?: string;
          last_feedback_deleted?: number;
          last_purged_at?: string;
          last_replays_deleted?: number;
          total_feedback_deleted?: number;
          total_replays_deleted?: number;
        };
        Relationships: [
          {
            foreignKeyName: "bug_report_retention_purges_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: true;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      calendar_events: {
        Row: {
          calendar_type: string;
          change_announced_at: string | null;
          class_id: number;
          created_at: string;
          description: Pii<"free_text", string> | null;
          end_announced_at: string | null;
          end_time: string;
          id: number;
          location: Pii<"free_text", string> | null;
          organizer_name: Pii<"name", string> | null;
          queue_name: string | null;
          raw_ics_data: Pii<"free_text", Json> | null;
          resolved_help_queue_id: number | null;
          start_announced_at: string | null;
          start_time: string;
          title: Pii<"free_text", string>;
          uid: string;
          updated_at: string;
        };
        Insert: {
          calendar_type: string;
          change_announced_at?: string | null;
          class_id: number;
          created_at?: string;
          description?: string | null;
          end_announced_at?: string | null;
          end_time: string;
          id?: number;
          location?: string | null;
          organizer_name?: string | null;
          queue_name?: string | null;
          raw_ics_data?: Json | null;
          resolved_help_queue_id?: number | null;
          start_announced_at?: string | null;
          start_time: string;
          title: string;
          uid: string;
          updated_at?: string;
        };
        Update: {
          calendar_type?: string;
          change_announced_at?: string | null;
          class_id?: number;
          created_at?: string;
          description?: string | null;
          end_announced_at?: string | null;
          end_time?: string;
          id?: number;
          location?: string | null;
          organizer_name?: string | null;
          queue_name?: string | null;
          raw_ics_data?: Json | null;
          resolved_help_queue_id?: number | null;
          start_announced_at?: string | null;
          start_time?: string;
          title?: string;
          uid?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "calendar_events_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "calendar_events_resolved_help_queue_id_fkey";
            columns: ["resolved_help_queue_id"];
            isOneToOne: false;
            referencedRelation: "help_queues";
            referencedColumns: ["id"];
          }
        ];
      };
      calendar_sync_state: {
        Row: {
          calendar_type: string;
          class_id: number;
          created_at: string;
          id: number;
          last_etag: string | null;
          last_hash: string | null;
          last_sync_at: string | null;
          sync_error: Pii<"free_text", string> | null;
        };
        Insert: {
          calendar_type: string;
          class_id: number;
          created_at?: string;
          id?: number;
          last_etag?: string | null;
          last_hash?: string | null;
          last_sync_at?: string | null;
          sync_error?: string | null;
        };
        Update: {
          calendar_type?: string;
          class_id?: number;
          created_at?: string;
          id?: number;
          last_etag?: string | null;
          last_hash?: string | null;
          last_sync_at?: string | null;
          sync_error?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "calendar_sync_state_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      capabilities: {
        Row: {
          description: string;
          name: string;
        };
        Insert: {
          description: string;
          name: string;
        };
        Update: {
          description?: string;
          name?: string;
        };
        Relationships: [];
      };
      class_metrics_totals: {
        Row: {
          active_graders_total: number | null;
          active_instructors_total: number | null;
          active_students_total: number | null;
          assignments_total: number | null;
          class_id: number;
          created_at: string;
          discussion_threads_total: number | null;
          gradebook_columns_total: number | null;
          grading_actions_comment_total: number;
          grading_actions_release_total: number;
          grading_actions_rubric_check_total: number;
          help_request_messages_total: number | null;
          help_requests_open: number | null;
          help_requests_total: number | null;
          hint_feedback_total: number | null;
          hint_feedback_useful_total: number | null;
          hint_feedback_with_comments: number | null;
          late_token_usage_total: number | null;
          llm_inference_total: number | null;
          llm_input_tokens_total: number | null;
          llm_output_tokens_total: number | null;
          notifications_unread: number | null;
          regrade_requests_total: number | null;
          submission_comments_total: number | null;
          submission_reviews_total: number | null;
          submissions_total: number | null;
          updated_at: string;
          video_meeting_participants_total: number | null;
          video_meeting_sessions_total: number | null;
          workflow_errors_total: number | null;
          workflow_runs_completed: number | null;
          workflow_runs_failed: number | null;
        };
        Insert: {
          active_graders_total?: number | null;
          active_instructors_total?: number | null;
          active_students_total?: number | null;
          assignments_total?: number | null;
          class_id: number;
          created_at?: string;
          discussion_threads_total?: number | null;
          gradebook_columns_total?: number | null;
          grading_actions_comment_total?: number;
          grading_actions_release_total?: number;
          grading_actions_rubric_check_total?: number;
          help_request_messages_total?: number | null;
          help_requests_open?: number | null;
          help_requests_total?: number | null;
          hint_feedback_total?: number | null;
          hint_feedback_useful_total?: number | null;
          hint_feedback_with_comments?: number | null;
          late_token_usage_total?: number | null;
          llm_inference_total?: number | null;
          llm_input_tokens_total?: number | null;
          llm_output_tokens_total?: number | null;
          notifications_unread?: number | null;
          regrade_requests_total?: number | null;
          submission_comments_total?: number | null;
          submission_reviews_total?: number | null;
          submissions_total?: number | null;
          updated_at?: string;
          video_meeting_participants_total?: number | null;
          video_meeting_sessions_total?: number | null;
          workflow_errors_total?: number | null;
          workflow_runs_completed?: number | null;
          workflow_runs_failed?: number | null;
        };
        Update: {
          active_graders_total?: number | null;
          active_instructors_total?: number | null;
          active_students_total?: number | null;
          assignments_total?: number | null;
          class_id?: number;
          created_at?: string;
          discussion_threads_total?: number | null;
          gradebook_columns_total?: number | null;
          grading_actions_comment_total?: number;
          grading_actions_release_total?: number;
          grading_actions_rubric_check_total?: number;
          help_request_messages_total?: number | null;
          help_requests_open?: number | null;
          help_requests_total?: number | null;
          hint_feedback_total?: number | null;
          hint_feedback_useful_total?: number | null;
          hint_feedback_with_comments?: number | null;
          late_token_usage_total?: number | null;
          llm_inference_total?: number | null;
          llm_input_tokens_total?: number | null;
          llm_output_tokens_total?: number | null;
          notifications_unread?: number | null;
          regrade_requests_total?: number | null;
          submission_comments_total?: number | null;
          submission_reviews_total?: number | null;
          submissions_total?: number | null;
          updated_at?: string;
          video_meeting_participants_total?: number | null;
          video_meeting_sessions_total?: number | null;
          workflow_errors_total?: number | null;
          workflow_runs_completed?: number | null;
          workflow_runs_failed?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "class_metrics_totals_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: true;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      class_roles: {
        Row: {
          class_id: number;
          created_at: string;
          default_for: Database["public"]["Enums"]["app_role"] | null;
          id: number;
          name: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          default_for?: Database["public"]["Enums"]["app_role"] | null;
          id?: number;
          name: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          default_for?: Database["public"]["Enums"]["app_role"] | null;
          id?: number;
          name?: string;
        };
        Relationships: [
          {
            foreignKeyName: "class_roles_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      class_sections: {
        Row: {
          campus: string | null;
          canvas_course_id: number | null;
          canvas_course_section_id: number | null;
          class_id: number;
          created_at: string;
          id: number;
          lti_context_id: string | null;
          meeting_location: string | null;
          meeting_times: string | null;
          name: string;
          sis_crn: number | null;
          time_zone: string | null;
          updated_at: string;
        };
        Insert: {
          campus?: string | null;
          canvas_course_id?: number | null;
          canvas_course_section_id?: number | null;
          class_id: number;
          created_at?: string;
          id?: number;
          lti_context_id?: string | null;
          meeting_location?: string | null;
          meeting_times?: string | null;
          name: string;
          sis_crn?: number | null;
          time_zone?: string | null;
          updated_at?: string;
        };
        Update: {
          campus?: string | null;
          canvas_course_id?: number | null;
          canvas_course_section_id?: number | null;
          class_id?: number;
          created_at?: string;
          id?: number;
          lti_context_id?: string | null;
          meeting_location?: string | null;
          meeting_times?: string | null;
          name?: string;
          sis_crn?: number | null;
          time_zone?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "class_sections_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      class_staff_settings: {
        Row: {
          class_id: number;
          created_at: string;
          id: number;
          setting_key: string;
          setting_value: Pii<"free_text", string> | null;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          id?: number;
          setting_key: string;
          setting_value?: string | null;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          id?: number;
          setting_key?: string;
          setting_value?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "class_staff_settings_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      classes: {
        Row: {
          archived: boolean | null;
          course_title: string | null;
          created_at: string;
          default_git_provider: string | null;
          deployment_channel: string;
          description: string | null;
          discord_channel_group_id: string | null;
          discord_server_claimed_at: string | null;
          discord_server_claimed_by: string | null;
          discord_server_id: string | null;
          end_date: string | null;
          events_ics_url: string | null;
          features: Json | null;
          forgejo_org: string | null;
          github_org: string | null;
          gradebook_id: number | null;
          handout_template_repo: string | null;
          id: number;
          is_demo: boolean;
          late_tokens_per_student: number;
          name: string | null;
          office_hours_description: string | null;
          office_hours_health_thresholds: Json;
          office_hours_ics_url: string | null;
          slug: string | null;
          solution_template_repo: string | null;
          start_date: string | null;
          term: number | null;
          time_zone: string;
        };
        Insert: {
          archived?: boolean | null;
          course_title?: string | null;
          created_at?: string;
          default_git_provider?: string | null;
          deployment_channel?: string;
          description?: string | null;
          discord_channel_group_id?: string | null;
          discord_server_claimed_at?: string | null;
          discord_server_claimed_by?: string | null;
          discord_server_id?: string | null;
          end_date?: string | null;
          events_ics_url?: string | null;
          features?: Json | null;
          forgejo_org?: string | null;
          github_org?: string | null;
          gradebook_id?: number | null;
          handout_template_repo?: string | null;
          id?: number;
          is_demo?: boolean;
          late_tokens_per_student?: number;
          name?: string | null;
          office_hours_description?: string | null;
          office_hours_health_thresholds?: Json;
          office_hours_ics_url?: string | null;
          slug?: string | null;
          solution_template_repo?: string | null;
          start_date?: string | null;
          term?: number | null;
          time_zone?: string;
        };
        Update: {
          archived?: boolean | null;
          course_title?: string | null;
          created_at?: string;
          default_git_provider?: string | null;
          deployment_channel?: string;
          description?: string | null;
          discord_channel_group_id?: string | null;
          discord_server_claimed_at?: string | null;
          discord_server_claimed_by?: string | null;
          discord_server_id?: string | null;
          end_date?: string | null;
          events_ics_url?: string | null;
          features?: Json | null;
          forgejo_org?: string | null;
          github_org?: string | null;
          gradebook_id?: number | null;
          handout_template_repo?: string | null;
          id?: number;
          is_demo?: boolean;
          late_tokens_per_student?: number;
          name?: string | null;
          office_hours_description?: string | null;
          office_hours_health_thresholds?: Json;
          office_hours_ics_url?: string | null;
          slug?: string | null;
          solution_template_repo?: string | null;
          start_date?: string | null;
          term?: number | null;
          time_zone?: string;
        };
        Relationships: [
          {
            foreignKeyName: "classes_discord_server_claimed_by_fkey";
            columns: ["discord_server_claimed_by"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "classes_gradebook_id_fkey";
            columns: ["gradebook_id"];
            isOneToOne: false;
            referencedRelation: "gradebooks";
            referencedColumns: ["id"];
          }
        ];
      };
      cli_gradebook_bulk_requests: {
        Row: {
          class_id: number;
          created_at: string;
          request_id: string;
          result: Pii<"free_text", Json>;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          request_id: string;
          result: Json;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          request_id?: string;
          result?: Json;
        };
        Relationships: [
          {
            foreignKeyName: "cli_gradebook_bulk_requests_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      coder_accounts: {
        Row: {
          coder_user_id: string;
          coder_username: Pii<"handle", string>;
          created_at: string;
          id: number;
          instance_url: string;
          user_id: string | null;
        };
        Insert: {
          coder_user_id: string;
          coder_username: string;
          created_at?: string;
          id?: never;
          instance_url: string;
          user_id?: string | null;
        };
        Update: {
          coder_user_id?: string;
          coder_username?: string;
          created_at?: string;
          id?: never;
          instance_url?: string;
          user_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "coder_accounts_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      coder_workspaces: {
        Row: {
          assignment_archived_seen_at: string | null;
          assignment_deleted_seen_at: string | null;
          assignment_id: number | null;
          class_archived_seen_at: string | null;
          class_id: number | null;
          cleanup_attempts: number;
          cleanup_last_error: Pii<"free_text", string> | null;
          cleanup_status: string;
          coder_user_id: string;
          coder_workspace_id: string | null;
          coder_workspace_name: string;
          created_at: string;
          id: number;
          instance_url: string;
          profile_id: string | null;
          repo_url: Pii<"handle", string>;
          repository_id: number;
          restart_phase: string | null;
          restart_started_at: string | null;
          restart_token: string | null;
          student_inactive_seen_at: string | null;
          superseded_at: string | null;
          updated_at: string;
          user_id: string | null;
        };
        Insert: {
          assignment_archived_seen_at?: string | null;
          assignment_deleted_seen_at?: string | null;
          assignment_id?: number | null;
          class_archived_seen_at?: string | null;
          class_id?: number | null;
          cleanup_attempts?: number;
          cleanup_last_error?: string | null;
          cleanup_status?: string;
          coder_user_id: string;
          coder_workspace_id?: string | null;
          coder_workspace_name: string;
          created_at?: string;
          id?: never;
          instance_url: string;
          profile_id?: string | null;
          repo_url: string;
          repository_id: number;
          restart_phase?: string | null;
          restart_started_at?: string | null;
          restart_token?: string | null;
          student_inactive_seen_at?: string | null;
          superseded_at?: string | null;
          updated_at?: string;
          user_id?: string | null;
        };
        Update: {
          assignment_archived_seen_at?: string | null;
          assignment_deleted_seen_at?: string | null;
          assignment_id?: number | null;
          class_archived_seen_at?: string | null;
          class_id?: number | null;
          cleanup_attempts?: number;
          cleanup_last_error?: string | null;
          cleanup_status?: string;
          coder_user_id?: string;
          coder_workspace_id?: string | null;
          coder_workspace_name?: string;
          created_at?: string;
          id?: never;
          instance_url?: string;
          profile_id?: string | null;
          repo_url?: string;
          repository_id?: number;
          restart_phase?: string | null;
          restart_started_at?: string | null;
          restart_token?: string | null;
          student_inactive_seen_at?: string | null;
          superseded_at?: string | null;
          updated_at?: string;
          user_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "coder_workspaces_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "coder_workspaces_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "coder_workspaces_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "coder_workspaces_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "coder_workspaces_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "coder_workspaces_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "coder_workspaces_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "coder_workspaces_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      course_grading_profiles: {
        Row: {
          assignee_pool: string;
          class_id: number;
          created_at: string;
          description: Pii<"free_text", string> | null;
          grader_subset_profile_ids: string[];
          id: number;
          is_default: boolean;
          name: Pii<"free_text", string>;
          review_due_hours: number;
          updated_at: string;
        };
        Insert: {
          assignee_pool?: string;
          class_id: number;
          created_at?: string;
          description?: string | null;
          grader_subset_profile_ids?: string[];
          id?: number;
          is_default?: boolean;
          name: string;
          review_due_hours?: number;
          updated_at?: string;
        };
        Update: {
          assignee_pool?: string;
          class_id?: number;
          created_at?: string;
          description?: string | null;
          grader_subset_profile_ids?: string[];
          id?: number;
          is_default?: boolean;
          name?: string;
          review_due_hours?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "course_grading_profiles_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      course_grading_reminder_settings: {
        Row: {
          cc_staff_profile_ids: string[];
          class_id: number;
          created_at: string;
          last_checked_at: string | null;
          last_overdue_sent_at: string | null;
          last_upcoming_sent_at: string | null;
          overdue_cc_mode: string;
          overdue_enabled: boolean;
          overdue_grace_hours: number;
          overdue_interval_hours: number;
          reply_to_profile_id: string | null;
          upcoming_cc_mode: string;
          upcoming_enabled: boolean;
          upcoming_hours_before: number;
          updated_at: string;
        };
        Insert: {
          cc_staff_profile_ids?: string[];
          class_id: number;
          created_at?: string;
          last_checked_at?: string | null;
          last_overdue_sent_at?: string | null;
          last_upcoming_sent_at?: string | null;
          overdue_cc_mode?: string;
          overdue_enabled?: boolean;
          overdue_grace_hours?: number;
          overdue_interval_hours?: number;
          reply_to_profile_id?: string | null;
          upcoming_cc_mode?: string;
          upcoming_enabled?: boolean;
          upcoming_hours_before?: number;
          updated_at?: string;
        };
        Update: {
          cc_staff_profile_ids?: string[];
          class_id?: number;
          created_at?: string;
          last_checked_at?: string | null;
          last_overdue_sent_at?: string | null;
          last_upcoming_sent_at?: string | null;
          overdue_cc_mode?: string;
          overdue_enabled?: boolean;
          overdue_grace_hours?: number;
          overdue_interval_hours?: number;
          reply_to_profile_id?: string | null;
          upcoming_cc_mode?: string;
          upcoming_enabled?: boolean;
          upcoming_hours_before?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "course_grading_reminder_settings_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: true;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "course_grading_reminder_settings_reply_to_profile_id_fkey";
            columns: ["reply_to_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "course_grading_reminder_settings_reply_to_profile_id_fkey";
            columns: ["reply_to_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      course_grading_reminder_throttle: {
        Row: {
          class_id: number;
          last_overdue_reminded_at: string | null;
          last_upcoming_reminded_at: string | null;
          recipient_profile_id: string;
        };
        Insert: {
          class_id: number;
          last_overdue_reminded_at?: string | null;
          last_upcoming_reminded_at?: string | null;
          recipient_profile_id: string;
        };
        Update: {
          class_id?: number;
          last_overdue_reminded_at?: string | null;
          last_upcoming_reminded_at?: string | null;
          recipient_profile_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "course_grading_reminder_throttle_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "course_grading_reminder_throttle_recipient_profile_id_fkey";
            columns: ["recipient_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "course_grading_reminder_throttle_recipient_profile_id_fkey";
            columns: ["recipient_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      deadline_regrade_batches: {
        Row: {
          assignment_id: number;
          class_id: number;
          created_at: string;
          created_by: string | null;
          id: number;
          new_due_date: string;
          old_due_date: string;
          old_minutes_due_after_lab: number | null;
          status: string;
          updated_at: string;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          created_at?: string;
          created_by?: string | null;
          id?: number;
          new_due_date: string;
          old_due_date: string;
          old_minutes_due_after_lab?: number | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          created_by?: string | null;
          id?: number;
          new_due_date?: string;
          old_due_date?: string;
          old_minutes_due_after_lab?: number | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "deadline_regrade_batches_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_batches_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_batches_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_batches_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "deadline_regrade_batches_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_batches_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_batches_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      deadline_regrade_candidates: {
        Row: {
          assignment_group_id: number | null;
          assignment_id: number;
          batch_id: number;
          class_id: number;
          commit_date: string | null;
          commit_message: Pii<"free_text", string> | null;
          created_at: string;
          current_score: Pii<"grade", number> | null;
          current_submission_id: number | null;
          decision: string;
          id: number;
          preview_in_flight: boolean;
          profile_id: string | null;
          pushed_at: string | null;
          repository: Pii<"handle", string>;
          repository_id: number;
          reservation_generation: number;
          sha: string;
          staged_error: Pii<"free_text", string> | null;
          staged_run_url: Pii<"handle", string> | null;
          staged_score: Pii<"grade", number> | null;
          staged_started_at: string | null;
          staged_status: string;
          staged_submission_id: number | null;
          staged_triggered_at: string | null;
          updated_at: string;
          window_start: Pii<"grade", string> | null;
        };
        Insert: {
          assignment_group_id?: number | null;
          assignment_id: number;
          batch_id: number;
          class_id: number;
          commit_date?: string | null;
          commit_message?: string | null;
          created_at?: string;
          current_score?: number | null;
          current_submission_id?: number | null;
          decision?: string;
          id?: number;
          preview_in_flight?: boolean;
          profile_id?: string | null;
          pushed_at?: string | null;
          repository: string;
          repository_id: number;
          reservation_generation?: number;
          sha: string;
          staged_error?: string | null;
          staged_run_url?: string | null;
          staged_score?: number | null;
          staged_started_at?: string | null;
          staged_status?: string;
          staged_submission_id?: number | null;
          staged_triggered_at?: string | null;
          updated_at?: string;
          window_start?: string | null;
        };
        Update: {
          assignment_group_id?: number | null;
          assignment_id?: number;
          batch_id?: number;
          class_id?: number;
          commit_date?: string | null;
          commit_message?: string | null;
          created_at?: string;
          current_score?: number | null;
          current_submission_id?: number | null;
          decision?: string;
          id?: number;
          preview_in_flight?: boolean;
          profile_id?: string | null;
          pushed_at?: string | null;
          repository?: string;
          repository_id?: number;
          reservation_generation?: number;
          sha?: string;
          staged_error?: string | null;
          staged_run_url?: string | null;
          staged_score?: number | null;
          staged_started_at?: string | null;
          staged_status?: string;
          staged_submission_id?: number | null;
          staged_triggered_at?: string | null;
          updated_at?: string;
          window_start?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "deadline_regrade_candidates_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_batch_id_fkey";
            columns: ["batch_id"];
            isOneToOne: false;
            referencedRelation: "deadline_regrade_batches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_current_submission_id_fkey";
            columns: ["current_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_current_submission_id_fkey";
            columns: ["current_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_current_submission_id_fkey";
            columns: ["current_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_current_submission_id_fkey";
            columns: ["current_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_staged_submission_id_fkey";
            columns: ["staged_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_staged_submission_id_fkey";
            columns: ["staged_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_staged_submission_id_fkey";
            columns: ["staged_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "deadline_regrade_candidates_staged_submission_id_fkey";
            columns: ["staged_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      discord_async_errors: {
        Row: {
          created_at: string;
          error_data: Pii<"free_text", Json>;
          guild_id: string;
          id: number;
          method: string;
        };
        Insert: {
          created_at?: string;
          error_data: Json;
          guild_id: string;
          id?: number;
          method: string;
        };
        Update: {
          created_at?: string;
          error_data?: Json;
          guild_id?: string;
          id?: number;
          method?: string;
        };
        Relationships: [];
      };
      discord_async_worker_dlq_messages: {
        Row: {
          class_id: number | null;
          created_at: string;
          debug_id: string | null;
          envelope: Pii<"free_text", Json>;
          error_message: Pii<"free_text", string> | null;
          error_type: string | null;
          id: number;
          last_error_context: Pii<"free_text", Json> | null;
          log_id: number | null;
          method: string;
          original_msg_id: number | null;
          retry_count: number;
        };
        Insert: {
          class_id?: number | null;
          created_at?: string;
          debug_id?: string | null;
          envelope: Json;
          error_message?: string | null;
          error_type?: string | null;
          id?: number;
          last_error_context?: Json | null;
          log_id?: number | null;
          method: string;
          original_msg_id?: number | null;
          retry_count: number;
        };
        Update: {
          class_id?: number | null;
          created_at?: string;
          debug_id?: string | null;
          envelope?: Json;
          error_message?: string | null;
          error_type?: string | null;
          id?: number;
          last_error_context?: Json | null;
          log_id?: number | null;
          method?: string;
          original_msg_id?: number | null;
          retry_count?: number;
        };
        Relationships: [
          {
            foreignKeyName: "discord_async_worker_dlq_messages_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      discord_channels: {
        Row: {
          channel_type: Database["public"]["Enums"]["discord_channel_type"];
          class_id: number;
          created_at: string;
          discord_channel_id: string;
          id: number;
          resource_id: number | null;
        };
        Insert: {
          channel_type: Database["public"]["Enums"]["discord_channel_type"];
          class_id: number;
          created_at?: string;
          discord_channel_id: string;
          id?: number;
          resource_id?: number | null;
        };
        Update: {
          channel_type?: Database["public"]["Enums"]["discord_channel_type"];
          class_id?: number;
          created_at?: string;
          discord_channel_id?: string;
          id?: number;
          resource_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "discord_channels_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      discord_circuit_breakers: {
        Row: {
          key: string;
          last_reason: Pii<"free_text", string> | null;
          open_until: string | null;
          scope: string;
          state: string;
          trip_count: number;
          updated_at: string;
        };
        Insert: {
          key: string;
          last_reason?: string | null;
          open_until?: string | null;
          scope: string;
          state?: string;
          trip_count?: number;
          updated_at?: string;
        };
        Update: {
          key?: string;
          last_reason?: string | null;
          open_until?: string | null;
          scope?: string;
          state?: string;
          trip_count?: number;
          updated_at?: string;
        };
        Relationships: [];
      };
      discord_invites: {
        Row: {
          class_id: number;
          created_at: string;
          expires_at: string;
          guild_id: string;
          id: number;
          invite_code: string;
          invite_url: string;
          used: boolean;
          user_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          expires_at: string;
          guild_id: string;
          id?: number;
          invite_code: string;
          invite_url: string;
          used?: boolean;
          user_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          expires_at?: string;
          guild_id?: string;
          id?: number;
          invite_code?: string;
          invite_url?: string;
          used?: boolean;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discord_invites_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discord_invites_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      discord_membership_status: {
        Row: {
          class_id: number;
          detail: Pii<"free_text", string> | null;
          discord_error_code: number | null;
          first_observed_at: string;
          guild_id: string;
          id: number;
          last_observed_at: string;
          last_reconciled_at: string | null;
          last_retry_requested_at: string | null;
          observed_count: number;
          observed_discord_id: Pii<"handle", string> | null;
          self_retry_count: number;
          self_retry_window_started_at: string | null;
          state: Database["public"]["Enums"]["discord_membership_state"];
          user_id: string;
        };
        Insert: {
          class_id: number;
          detail?: string | null;
          discord_error_code?: number | null;
          first_observed_at?: string;
          guild_id: string;
          id?: number;
          last_observed_at?: string;
          last_reconciled_at?: string | null;
          last_retry_requested_at?: string | null;
          observed_count?: number;
          observed_discord_id?: string | null;
          self_retry_count?: number;
          self_retry_window_started_at?: string | null;
          state: Database["public"]["Enums"]["discord_membership_state"];
          user_id: string;
        };
        Update: {
          class_id?: number;
          detail?: string | null;
          discord_error_code?: number | null;
          first_observed_at?: string;
          guild_id?: string;
          id?: number;
          last_observed_at?: string;
          last_reconciled_at?: string | null;
          last_retry_requested_at?: string | null;
          observed_count?: number;
          observed_discord_id?: string | null;
          self_retry_count?: number;
          self_retry_window_started_at?: string | null;
          state?: Database["public"]["Enums"]["discord_membership_state"];
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discord_membership_status_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discord_membership_status_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      discord_messages: {
        Row: {
          class_id: number;
          created_at: string;
          delete_failed_at: string | null;
          delete_failed_reason: string | null;
          discord_channel_id: string;
          discord_message_id: string;
          id: number;
          last_synced_stats: Json | null;
          resource_id: number;
          resource_type: Database["public"]["Enums"]["discord_resource_type"];
        };
        Insert: {
          class_id: number;
          created_at?: string;
          delete_failed_at?: string | null;
          delete_failed_reason?: string | null;
          discord_channel_id: string;
          discord_message_id: string;
          id?: number;
          last_synced_stats?: Json | null;
          resource_id: number;
          resource_type: Database["public"]["Enums"]["discord_resource_type"];
        };
        Update: {
          class_id?: number;
          created_at?: string;
          delete_failed_at?: string | null;
          delete_failed_reason?: string | null;
          discord_channel_id?: string;
          discord_message_id?: string;
          id?: number;
          last_synced_stats?: Json | null;
          resource_id?: number;
          resource_type?: Database["public"]["Enums"]["discord_resource_type"];
        };
        Relationships: [
          {
            foreignKeyName: "discord_messages_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      discord_roles: {
        Row: {
          class_id: number;
          created_at: string;
          discord_role_id: string;
          id: number;
          role_type: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          discord_role_id: string;
          id?: number;
          role_type: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          discord_role_id?: string;
          id?: number;
          role_type?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discord_roles_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      discussion_digest_items: {
        Row: {
          action: string | null;
          author_name: Pii<"name", string>;
          body: Pii<"free_text", string> | null;
          class_id: number;
          comment_id: number | null;
          created_at: string;
          id: number;
          msg_id: number | null;
          notification_reason: string | null;
          teaser: Pii<"free_text", string> | null;
          thread_id: number;
          thread_name: Pii<"free_text", string>;
          thread_url: string | null;
          topic_id: number | null;
          user_id: string;
        };
        Insert: {
          action?: string | null;
          author_name: string;
          body?: string | null;
          class_id: number;
          comment_id?: number | null;
          created_at?: string;
          id?: number;
          msg_id?: number | null;
          notification_reason?: string | null;
          teaser?: string | null;
          thread_id: number;
          thread_name: string;
          thread_url?: string | null;
          topic_id?: number | null;
          user_id: string;
        };
        Update: {
          action?: string | null;
          author_name?: string;
          body?: string | null;
          class_id?: number;
          comment_id?: number | null;
          created_at?: string;
          id?: number;
          msg_id?: number | null;
          notification_reason?: string | null;
          teaser?: string | null;
          thread_id?: number;
          thread_name?: string;
          thread_url?: string | null;
          topic_id?: number | null;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discussion_digest_items_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_digest_items_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      discussion_digest_send_times: {
        Row: {
          class_id: number;
          last_sent_at: string;
          user_id: string;
        };
        Insert: {
          class_id: number;
          last_sent_at?: string;
          user_id: string;
        };
        Update: {
          class_id?: number;
          last_sent_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discussion_digest_send_times_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_digest_send_times_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      discussion_thread_likes: {
        Row: {
          created_at: string;
          creator: string;
          discussion_thread: number;
          emoji: string;
          id: number;
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          creator: string;
          discussion_thread: number;
          emoji: string;
          id?: number;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          creator?: string;
          discussion_thread?: number;
          emoji?: string;
          id?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discussion_thread_likes_discussion_thread_fkey";
            columns: ["discussion_thread"];
            isOneToOne: false;
            referencedRelation: "discussion_threads";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_thread_likes_user_fkey";
            columns: ["creator"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_thread_likes_user_fkey";
            columns: ["creator"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      discussion_thread_read_status: {
        Row: {
          created_at: string;
          discussion_thread_id: number;
          discussion_thread_root_id: number;
          id: number;
          read_at: string | null;
          updated_at: string;
          user_id: string;
        };
        Insert: {
          created_at?: string;
          discussion_thread_id: number;
          discussion_thread_root_id: number;
          id?: number;
          read_at?: string | null;
          updated_at?: string;
          user_id?: string;
        };
        Update: {
          created_at?: string;
          discussion_thread_id?: number;
          discussion_thread_root_id?: number;
          id?: number;
          read_at?: string | null;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discussion_thread_read_status_discussion_thread_id_fkey";
            columns: ["discussion_thread_id"];
            isOneToOne: false;
            referencedRelation: "discussion_threads";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_thread_read_status_discussion_thread_root_id_fkey";
            columns: ["discussion_thread_root_id"];
            isOneToOne: false;
            referencedRelation: "discussion_threads";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_thread_read_status_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      discussion_thread_watchers: {
        Row: {
          class_id: number;
          created_at: string;
          discussion_thread_root_id: number;
          enabled: boolean;
          id: number;
          updated_at: string;
          user_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          discussion_thread_root_id: number;
          enabled?: boolean;
          id?: number;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          discussion_thread_root_id?: number;
          enabled?: boolean;
          id?: number;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discussion_thread_watchers_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_thread_watchers_discussion_thread_root_id_fkey";
            columns: ["discussion_thread_root_id"];
            isOneToOne: false;
            referencedRelation: "discussion_threads";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_thread_watchers_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      discussion_threads: {
        Row: {
          answer: number | null;
          author: string;
          body: Pii<"free_text", string>;
          children_count: number;
          class_id: number;
          created_at: string;
          draft: boolean;
          duplicate_marked_at: string | null;
          duplicate_marked_by_display_name: Pii<"name", string> | null;
          duplicate_marked_by_user_id: string | null;
          duplicate_original_subject: Pii<"free_text", string> | null;
          edited_at: string | null;
          hidden_with_thread: boolean;
          id: number;
          instructors_only: boolean;
          is_question: boolean;
          likes_count: number;
          ordinal: number | null;
          parent: number | null;
          pinned: boolean;
          root: number | null;
          root_class_id: number | null;
          subject: Pii<"free_text", string>;
          topic_id: number;
          updated_at: string;
        };
        Insert: {
          answer?: number | null;
          author: string;
          body: string;
          children_count?: number;
          class_id: number;
          created_at?: string;
          draft?: boolean;
          duplicate_marked_at?: string | null;
          duplicate_marked_by_display_name?: string | null;
          duplicate_marked_by_user_id?: string | null;
          duplicate_original_subject?: string | null;
          edited_at?: string | null;
          hidden_with_thread?: boolean;
          id?: number;
          instructors_only?: boolean;
          is_question?: boolean;
          likes_count?: number;
          ordinal?: number | null;
          parent?: number | null;
          pinned?: boolean;
          root?: number | null;
          root_class_id?: number | null;
          subject: string;
          topic_id: number;
          updated_at?: string;
        };
        Update: {
          answer?: number | null;
          author?: string;
          body?: string;
          children_count?: number;
          class_id?: number;
          created_at?: string;
          draft?: boolean;
          duplicate_marked_at?: string | null;
          duplicate_marked_by_display_name?: string | null;
          duplicate_marked_by_user_id?: string | null;
          duplicate_original_subject?: string | null;
          edited_at?: string | null;
          hidden_with_thread?: boolean;
          id?: number;
          instructors_only?: boolean;
          is_question?: boolean;
          likes_count?: number;
          ordinal?: number | null;
          parent?: number | null;
          pinned?: boolean;
          root?: number | null;
          root_class_id?: number | null;
          subject?: string;
          topic_id?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "dicussion_threads_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "dicussion_threads_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "dicussion_threads_class_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "dicussion_threads_parent_fkey";
            columns: ["parent"];
            isOneToOne: false;
            referencedRelation: "discussion_threads";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_threads_answer_fkey";
            columns: ["answer"];
            isOneToOne: false;
            referencedRelation: "discussion_threads";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_threads_root_fkey";
            columns: ["root"];
            isOneToOne: false;
            referencedRelation: "discussion_threads";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_threads_topic_id_fkey";
            columns: ["topic_id"];
            isOneToOne: false;
            referencedRelation: "discussion_topics";
            referencedColumns: ["id"];
          }
        ];
      };
      discussion_topic_followers: {
        Row: {
          class_id: number;
          created_at: string;
          following: boolean;
          id: number;
          topic_id: number;
          updated_at: string;
          user_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          following?: boolean;
          id?: number;
          topic_id: number;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          following?: boolean;
          id?: number;
          topic_id?: number;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discussion_topic_followers_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_topic_followers_topic_id_fkey";
            columns: ["topic_id"];
            isOneToOne: false;
            referencedRelation: "discussion_topics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_topic_followers_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      discussion_topics: {
        Row: {
          assignment_id: number | null;
          class_id: number;
          color: string;
          created_at: string;
          default_follow: boolean;
          description: string;
          discord_channel_id: string | null;
          icon: string | null;
          id: number;
          ordinal: number;
          show_in_office_hours: boolean;
          topic: string;
          updated_at: string;
        };
        Insert: {
          assignment_id?: number | null;
          class_id: number;
          color: string;
          created_at?: string;
          default_follow?: boolean;
          description: string;
          discord_channel_id?: string | null;
          icon?: string | null;
          id?: number;
          ordinal?: number;
          show_in_office_hours?: boolean;
          topic: string;
          updated_at?: string;
        };
        Update: {
          assignment_id?: number | null;
          class_id?: number;
          color?: string;
          created_at?: string;
          default_follow?: boolean;
          description?: string;
          discord_channel_id?: string | null;
          icon?: string | null;
          id?: number;
          ordinal?: number;
          show_in_office_hours?: boolean;
          topic?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "discussion_topics_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_topics_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_topics_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "discussion_topics_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "discussion_topics_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      e2e_github_calls: {
        Row: {
          args: Pii<"free_text", Json>;
          created_at: string;
          fn: string;
          id: number;
          scope: string | null;
        };
        Insert: {
          args: Json;
          created_at?: string;
          fn: string;
          id?: number;
          scope?: string | null;
        };
        Update: {
          args?: Json;
          created_at?: string;
          fn?: string;
          id?: number;
          scope?: string | null;
        };
        Relationships: [];
      };
      email_batches: {
        Row: {
          body: Pii<"free_text", string>;
          cc_emails: Pii<"email", Json>;
          class_id: number;
          created_at: string;
          id: number;
          reply_to: Pii<"email", string> | null;
          subject: Pii<"free_text", string>;
        };
        Insert: {
          body: string;
          cc_emails: Json;
          class_id: number;
          created_at?: string;
          id?: number;
          reply_to?: string | null;
          subject: string;
        };
        Update: {
          body?: string;
          cc_emails?: Json;
          class_id?: number;
          created_at?: string;
          id?: number;
          reply_to?: string | null;
          subject?: string;
        };
        Relationships: [
          {
            foreignKeyName: "email_batches_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      emails: {
        Row: {
          batch_id: number;
          body: Pii<"free_text", string>;
          cc_emails: Pii<"email", Json>;
          class_id: number;
          created_at: string;
          id: number;
          reply_to: Pii<"email", string> | null;
          subject: Pii<"free_text", string>;
          user_id: string;
        };
        Insert: {
          batch_id: number;
          body: string;
          cc_emails: Json;
          class_id: number;
          created_at?: string;
          id?: number;
          reply_to?: string | null;
          subject: string;
          user_id: string;
        };
        Update: {
          batch_id?: number;
          body?: string;
          cc_emails?: Json;
          class_id?: number;
          created_at?: string;
          id?: number;
          reply_to?: string | null;
          subject?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "emails_batch_id_fkey";
            columns: ["batch_id"];
            isOneToOne: false;
            referencedRelation: "email_batches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "emails_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "emails_users_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      error_pin_rules: {
        Row: {
          error_pin_id: number;
          id: number;
          match_type: string;
          match_value: string;
          match_value_max: string | null;
          ordinal: number;
          target: Database["public"]["Enums"]["error_pin_rule_target"];
          test_name_filter: string | null;
        };
        Insert: {
          error_pin_id: number;
          id?: number;
          match_type?: string;
          match_value: string;
          match_value_max?: string | null;
          ordinal?: number;
          target: Database["public"]["Enums"]["error_pin_rule_target"];
          test_name_filter?: string | null;
        };
        Update: {
          error_pin_id?: number;
          id?: number;
          match_type?: string;
          match_value?: string;
          match_value_max?: string | null;
          ordinal?: number;
          target?: Database["public"]["Enums"]["error_pin_rule_target"];
          test_name_filter?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "error_pin_rules_error_pin_id_fkey";
            columns: ["error_pin_id"];
            isOneToOne: false;
            referencedRelation: "error_pins";
            referencedColumns: ["id"];
          }
        ];
      };
      error_pin_submission_matches: {
        Row: {
          error_pin_id: number;
          grader_result_test_id: number | null;
          id: number;
          matched_at: string;
          submission_id: number;
        };
        Insert: {
          error_pin_id: number;
          grader_result_test_id?: number | null;
          id?: number;
          matched_at?: string;
          submission_id: number;
        };
        Update: {
          error_pin_id?: number;
          grader_result_test_id?: number | null;
          id?: number;
          matched_at?: string;
          submission_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "error_pin_submission_matches_error_pin_id_fkey";
            columns: ["error_pin_id"];
            isOneToOne: false;
            referencedRelation: "error_pins";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pin_submission_matches_grader_result_test_id_fkey";
            columns: ["grader_result_test_id"];
            isOneToOne: false;
            referencedRelation: "grader_result_tests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pin_submission_matches_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pin_submission_matches_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pin_submission_matches_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "error_pin_submission_matches_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      error_pins: {
        Row: {
          assignment_id: number | null;
          class_id: number;
          created_at: string;
          created_by: string;
          discussion_thread_id: number;
          enabled: boolean;
          id: number;
          rule_logic: string;
        };
        Insert: {
          assignment_id?: number | null;
          class_id: number;
          created_at?: string;
          created_by: string;
          discussion_thread_id: number;
          enabled?: boolean;
          id?: number;
          rule_logic?: string;
        };
        Update: {
          assignment_id?: number | null;
          class_id?: number;
          created_at?: string;
          created_by?: string;
          discussion_thread_id?: number;
          enabled?: boolean;
          id?: number;
          rule_logic?: string;
        };
        Relationships: [
          {
            foreignKeyName: "error_pins_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pins_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pins_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pins_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "error_pins_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pins_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "error_pins_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "error_pins_discussion_thread_id_fkey";
            columns: ["discussion_thread_id"];
            isOneToOne: false;
            referencedRelation: "discussion_threads";
            referencedColumns: ["id"];
          }
        ];
      };
      exam_async_worker_dlq_messages: {
        Row: {
          class_id: number | null;
          created_at: string;
          debug_id: string | null;
          envelope: Pii<"free_text", Json> | null;
          error_message: Pii<"free_text", string> | null;
          error_type: string | null;
          id: number;
          last_error_context: Pii<"free_text", Json> | null;
          method: string | null;
          original_msg_id: number | null;
          retry_count: number;
        };
        Insert: {
          class_id?: number | null;
          created_at?: string;
          debug_id?: string | null;
          envelope?: Json | null;
          error_message?: string | null;
          error_type?: string | null;
          id?: number;
          last_error_context?: Json | null;
          method?: string | null;
          original_msg_id?: number | null;
          retry_count?: number;
        };
        Update: {
          class_id?: number | null;
          created_at?: string;
          debug_id?: string | null;
          envelope?: Json | null;
          error_message?: string | null;
          error_type?: string | null;
          id?: number;
          last_error_context?: Json | null;
          method?: string | null;
          original_msg_id?: number | null;
          retry_count?: number;
        };
        Relationships: [];
      };
      exam_question_regions: {
        Row: {
          class_id: number;
          created_at: string;
          exam_id: number;
          exam_question_id: number | null;
          height: number;
          id: number;
          kind: string;
          page_number: number;
          width: number;
          x: number;
          y: number;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          exam_id: number;
          exam_question_id?: number | null;
          height: number;
          id?: number;
          kind?: string;
          page_number: number;
          width: number;
          x: number;
          y: number;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          exam_id?: number;
          exam_question_id?: number | null;
          height?: number;
          id?: number;
          kind?: string;
          page_number?: number;
          width?: number;
          x?: number;
          y?: number;
        };
        Relationships: [
          {
            foreignKeyName: "exam_question_regions_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_question_regions_exam_class_fkey";
            columns: ["exam_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "exams";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "exam_question_regions_question_exam_fkey";
            columns: ["exam_question_id", "exam_id"];
            isOneToOne: false;
            referencedRelation: "exam_questions";
            referencedColumns: ["id", "exam_id"];
          }
        ];
      };
      exam_questions: {
        Row: {
          answer_type: string | null;
          choices: Pii<"free_text", Json> | null;
          class_id: number;
          correct_answer: Pii<"free_text", Json> | null;
          created_at: string;
          exam_id: number;
          grading_tolerance: number | null;
          id: number;
          label: string | null;
          level: number;
          ordinal: number;
          parent_id: number | null;
          points: Pii<"grade", number> | null;
          prompt: Pii<"free_text", string> | null;
        };
        Insert: {
          answer_type?: string | null;
          choices?: Json | null;
          class_id: number;
          correct_answer?: Json | null;
          created_at?: string;
          exam_id: number;
          grading_tolerance?: number | null;
          id?: number;
          label?: string | null;
          level: number;
          ordinal?: number;
          parent_id?: number | null;
          points?: number | null;
          prompt?: string | null;
        };
        Update: {
          answer_type?: string | null;
          choices?: Json | null;
          class_id?: number;
          correct_answer?: Json | null;
          created_at?: string;
          exam_id?: number;
          grading_tolerance?: number | null;
          id?: number;
          label?: string | null;
          level?: number;
          ordinal?: number;
          parent_id?: number | null;
          points?: number | null;
          prompt?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "exam_questions_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_questions_exam_class_fkey";
            columns: ["exam_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "exams";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "exam_questions_parent_id_fkey";
            columns: ["parent_id"];
            isOneToOne: false;
            referencedRelation: "exam_questions";
            referencedColumns: ["id"];
          }
        ];
      };
      exam_scan_batches: {
        Row: {
          class_id: number;
          created_at: string;
          error: Pii<"free_text", string> | null;
          exam_id: number;
          id: number;
          original_pdf_path: string | null;
          pages_per_exam: number;
          status: string;
          status_changed_at: string;
          total_pages: number;
          uploaded_by: string | null;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          error?: string | null;
          exam_id: number;
          id?: number;
          original_pdf_path?: string | null;
          pages_per_exam?: number;
          status?: string;
          status_changed_at?: string;
          total_pages?: number;
          uploaded_by?: string | null;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          error?: string | null;
          exam_id?: number;
          id?: number;
          original_pdf_path?: string | null;
          pages_per_exam?: number;
          status?: string;
          status_changed_at?: string;
          total_pages?: number;
          uploaded_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "exam_scan_batches_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_scan_batches_exam_class_fkey";
            columns: ["exam_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "exams";
            referencedColumns: ["id", "class_id"];
          }
        ];
      };
      exam_scan_pages: {
        Row: {
          batch_id: number;
          class_id: number;
          created_at: string;
          exam_id: number;
          height: number;
          id: number;
          image_path: string;
          ocr_data: Pii<"free_text", Json> | null;
          ocr_text: Pii<"free_text", string> | null;
          page_index: number;
          scanned_submission_id: number | null;
          width: number;
        };
        Insert: {
          batch_id: number;
          class_id: number;
          created_at?: string;
          exam_id: number;
          height: number;
          id?: number;
          image_path: string;
          ocr_data?: Json | null;
          ocr_text?: string | null;
          page_index: number;
          scanned_submission_id?: number | null;
          width: number;
        };
        Update: {
          batch_id?: number;
          class_id?: number;
          created_at?: string;
          exam_id?: number;
          height?: number;
          id?: number;
          image_path?: string;
          ocr_data?: Json | null;
          ocr_text?: string | null;
          page_index?: number;
          scanned_submission_id?: number | null;
          width?: number;
        };
        Relationships: [
          {
            foreignKeyName: "exam_scan_pages_batch_class_fkey";
            columns: ["batch_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "exam_scan_batches";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "exam_scan_pages_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_scan_pages_exam_id_fkey";
            columns: ["exam_id"];
            isOneToOne: false;
            referencedRelation: "exams";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_scan_pages_scanned_submission_id_fkey";
            columns: ["scanned_submission_id"];
            isOneToOne: false;
            referencedRelation: "exam_scanned_submissions";
            referencedColumns: ["id"];
          }
        ];
      };
      exam_scanned_submissions: {
        Row: {
          batch_id: number;
          class_id: number;
          created_at: string;
          detected_name: Pii<"name", string> | null;
          detected_sis_id: Pii<"handle", string> | null;
          exam_id: number;
          exam_index: number;
          extracted: Pii<"free_text", Json> | null;
          finalized_at: string | null;
          id: number;
          match_confidence: number | null;
          match_status: string;
          matched_profile_id: string | null;
          submission_id: number | null;
        };
        Insert: {
          batch_id: number;
          class_id: number;
          created_at?: string;
          detected_name?: string | null;
          detected_sis_id?: string | null;
          exam_id: number;
          exam_index: number;
          extracted?: Json | null;
          finalized_at?: string | null;
          id?: number;
          match_confidence?: number | null;
          match_status?: string;
          matched_profile_id?: string | null;
          submission_id?: number | null;
        };
        Update: {
          batch_id?: number;
          class_id?: number;
          created_at?: string;
          detected_name?: string | null;
          detected_sis_id?: string | null;
          exam_id?: number;
          exam_index?: number;
          extracted?: Json | null;
          finalized_at?: string | null;
          id?: number;
          match_confidence?: number | null;
          match_status?: string;
          matched_profile_id?: string | null;
          submission_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "exam_scanned_submissions_batch_scope_fkey";
            columns: ["batch_id", "exam_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "exam_scan_batches";
            referencedColumns: ["id", "exam_id", "class_id"];
          },
          {
            foreignKeyName: "exam_scanned_submissions_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_scanned_submissions_exam_class_fkey";
            columns: ["exam_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "exams";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "exam_scanned_submissions_matched_profile_id_fkey";
            columns: ["matched_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_scanned_submissions_matched_profile_id_fkey";
            columns: ["matched_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "exam_scanned_submissions_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_scanned_submissions_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_scanned_submissions_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "exam_scanned_submissions_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      exam_template_extraction_jobs: {
        Row: {
          class_id: number;
          created_at: string;
          created_by: string | null;
          error: Pii<"free_text", string> | null;
          exam_id: number;
          finished_at: string | null;
          groups_done: number;
          groups_total: number | null;
          id: number;
          result: Pii<"free_text", Json> | null;
          started_at: string | null;
          status: string;
          template_page_ids: number[] | null;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          created_by?: string | null;
          error?: string | null;
          exam_id: number;
          finished_at?: string | null;
          groups_done?: number;
          groups_total?: number | null;
          id?: number;
          result?: Json | null;
          started_at?: string | null;
          status?: string;
          template_page_ids?: number[] | null;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          created_by?: string | null;
          error?: string | null;
          exam_id?: number;
          finished_at?: string | null;
          groups_done?: number;
          groups_total?: number | null;
          id?: number;
          result?: Json | null;
          started_at?: string | null;
          status?: string;
          template_page_ids?: number[] | null;
        };
        Relationships: [
          {
            foreignKeyName: "exam_template_extraction_jobs_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_template_extraction_jobs_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "exam_template_extraction_jobs_exam_id_fkey";
            columns: ["exam_id"];
            isOneToOne: false;
            referencedRelation: "exams";
            referencedColumns: ["id"];
          }
        ];
      };
      exam_template_pages: {
        Row: {
          class_id: number;
          created_at: string;
          exam_id: number;
          height: number;
          id: number;
          image_path: string;
          ocr_data: Json | null;
          page_number: number;
          width: number;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          exam_id: number;
          height: number;
          id?: number;
          image_path: string;
          ocr_data?: Json | null;
          page_number: number;
          width: number;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          exam_id?: number;
          height?: number;
          id?: number;
          image_path?: string;
          ocr_data?: Json | null;
          page_number?: number;
          width?: number;
        };
        Relationships: [
          {
            foreignKeyName: "exam_template_pages_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "exam_template_pages_exam_class_fkey";
            columns: ["exam_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "exams";
            referencedColumns: ["id", "class_id"];
          }
        ];
      };
      exams: {
        Row: {
          assignment_id: number;
          class_id: number;
          created_at: string;
          created_by: string | null;
          delivery_mode: string;
          id: number;
          num_pages: number;
          status: string;
          template_markdown: string | null;
          template_pdf_path: string | null;
          template_source_type: string;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          created_at?: string;
          created_by?: string | null;
          delivery_mode?: string;
          id?: number;
          num_pages?: number;
          status?: string;
          template_markdown?: string | null;
          template_pdf_path?: string | null;
          template_source_type?: string;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          created_by?: string | null;
          delivery_mode?: string;
          id?: number;
          num_pages?: number;
          status?: string;
          template_markdown?: string | null;
          template_pdf_path?: string | null;
          template_source_type?: string;
        };
        Relationships: [
          {
            foreignKeyName: "exams_assignment_class_fkey";
            columns: ["assignment_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "exams_assignment_class_fkey";
            columns: ["assignment_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "exams_assignment_class_fkey";
            columns: ["assignment_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "exams_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      flashcard_decks: {
        Row: {
          class_id: number;
          created_at: string;
          creator_id: string;
          deleted_at: string | null;
          description: string | null;
          id: number;
          name: string;
          updated_at: string | null;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          creator_id: string;
          deleted_at?: string | null;
          description?: string | null;
          id?: number;
          name: string;
          updated_at?: string | null;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          creator_id?: string;
          deleted_at?: string | null;
          description?: string | null;
          id?: number;
          name?: string;
          updated_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "flashcard_decks_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_decks_creator_id_fkey";
            columns: ["creator_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      flashcard_interaction_logs: {
        Row: {
          action: Database["public"]["Enums"]["flashcard_actions"];
          card_id: number | null;
          class_id: number;
          created_at: string;
          deck_id: number;
          duration_on_card_ms: number;
          id: number;
          student_id: string;
        };
        Insert: {
          action: Database["public"]["Enums"]["flashcard_actions"];
          card_id?: number | null;
          class_id: number;
          created_at?: string;
          deck_id: number;
          duration_on_card_ms: number;
          id?: number;
          student_id: string;
        };
        Update: {
          action?: Database["public"]["Enums"]["flashcard_actions"];
          card_id?: number | null;
          class_id?: number;
          created_at?: string;
          deck_id?: number;
          duration_on_card_ms?: number;
          id?: number;
          student_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "flashcard_interaction_logs_card_id_fkey";
            columns: ["card_id"];
            isOneToOne: false;
            referencedRelation: "flashcards";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_deck_id_fkey";
            columns: ["deck_id"];
            isOneToOne: false;
            referencedRelation: "flashcard_deck_analytics";
            referencedColumns: ["deck_id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_deck_id_fkey";
            columns: ["deck_id"];
            isOneToOne: false;
            referencedRelation: "flashcard_decks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      flashcards: {
        Row: {
          answer: string;
          class_id: number;
          created_at: string;
          deck_id: number;
          deleted_at: string | null;
          id: number;
          order: number | null;
          prompt: string;
          title: string;
          updated_at: string | null;
        };
        Insert: {
          answer: string;
          class_id: number;
          created_at?: string;
          deck_id: number;
          deleted_at?: string | null;
          id?: number;
          order?: number | null;
          prompt: string;
          title: string;
          updated_at?: string | null;
        };
        Update: {
          answer?: string;
          class_id?: number;
          created_at?: string;
          deck_id?: number;
          deleted_at?: string | null;
          id?: number;
          order?: number | null;
          prompt?: string;
          title?: string;
          updated_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "flashcards_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcards_deck_id_fkey";
            columns: ["deck_id"];
            isOneToOne: false;
            referencedRelation: "flashcard_deck_analytics";
            referencedColumns: ["deck_id"];
          },
          {
            foreignKeyName: "flashcards_deck_id_fkey";
            columns: ["deck_id"];
            isOneToOne: false;
            referencedRelation: "flashcard_decks";
            referencedColumns: ["id"];
          }
        ];
      };
      forgejo_class_staff_teams: {
        Row: {
          class_id: number;
          created_at: string;
          instance_url: string;
          org: string;
          team: string;
          team_id: number | null;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          instance_url: string;
          org: string;
          team: string;
          team_id?: number | null;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          instance_url?: string;
          org?: string;
          team?: string;
          team_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "forgejo_class_staff_teams_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      forgejo_group_repo_revocations: {
        Row: {
          assignment_group_id: number;
          claim_id: number | null;
          claimed_at: string | null;
          created_at: string;
          first_revoked_at: string | null;
          id: number;
          instance_url: string;
          login: Pii<"handle", string>;
          profile_id: string;
          repository: Pii<"handle", string>;
          repository_id: number | null;
        };
        Insert: {
          assignment_group_id: number;
          claim_id?: number | null;
          claimed_at?: string | null;
          created_at?: string;
          first_revoked_at?: string | null;
          id?: never;
          instance_url: string;
          login: string;
          profile_id: string;
          repository: string;
          repository_id?: number | null;
        };
        Update: {
          assignment_group_id?: number;
          claim_id?: number | null;
          claimed_at?: string | null;
          created_at?: string;
          first_revoked_at?: string | null;
          id?: never;
          instance_url?: string;
          login?: string;
          profile_id?: string;
          repository?: string;
          repository_id?: number | null;
        };
        Relationships: [];
      };
      forgejo_repo_archives: {
        Row: {
          archived_as: Pii<"free_text", string> | null;
          archived_at: string | null;
          claimed_at: string | null;
          class_id: number;
          id: number;
          queued_at: string;
          repository: Pii<"free_text", string>;
        };
        Insert: {
          archived_as?: string | null;
          archived_at?: string | null;
          claimed_at?: string | null;
          class_id: number;
          id?: never;
          queued_at?: string;
          repository: string;
        };
        Update: {
          archived_as?: string | null;
          archived_at?: string | null;
          claimed_at?: string | null;
          class_id?: number;
          id?: never;
          queued_at?: string;
          repository?: string;
        };
        Relationships: [];
      };
      forgejo_repo_tokens: {
        Row: {
          first_revoked_at: string | null;
          id: number;
          instance_url: string;
          recorded_at: string;
          repository_id: number;
          revoke_claim_id: number | null;
          revoke_claimed_at: string | null;
          user_id: string;
        };
        Insert: {
          first_revoked_at?: string | null;
          id?: never;
          instance_url: string;
          recorded_at?: string;
          repository_id: number;
          revoke_claim_id?: number | null;
          revoke_claimed_at?: string | null;
          user_id: string;
        };
        Update: {
          first_revoked_at?: string | null;
          id?: never;
          instance_url?: string;
          recorded_at?: string;
          repository_id?: number;
          revoke_claim_id?: number | null;
          revoke_claimed_at?: string | null;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "forgejo_repo_tokens_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      git_accounts: {
        Row: {
          claimed_at: string;
          created_at: string;
          id: number;
          instance_url: string;
          login: Pii<"handle", string> | null;
          provider: string;
          remote_user_id: Pii<"handle", number> | null;
          user_id: string;
        };
        Insert: {
          claimed_at?: string;
          created_at?: string;
          id?: never;
          instance_url: string;
          login?: string | null;
          provider: string;
          remote_user_id?: number | null;
          user_id: string;
        };
        Update: {
          claimed_at?: string;
          created_at?: string;
          id?: never;
          instance_url?: string;
          login?: string | null;
          provider?: string;
          remote_user_id?: number | null;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "git_accounts_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      github_async_errors: {
        Row: {
          created_at: string;
          error_data: Pii<"free_text", Json>;
          id: number;
          method: string;
          org: string;
        };
        Insert: {
          created_at?: string;
          error_data: Json;
          id?: number;
          method: string;
          org: string;
        };
        Update: {
          created_at?: string;
          error_data?: Json;
          id?: number;
          method?: string;
          org?: string;
        };
        Relationships: [];
      };
      github_circuit_breaker_events: {
        Row: {
          id: number;
          key: string;
          opened_at: string;
          reason: Pii<"free_text", string> | null;
          scope: string;
        };
        Insert: {
          id?: number;
          key: string;
          opened_at?: string;
          reason?: string | null;
          scope: string;
        };
        Update: {
          id?: number;
          key?: string;
          opened_at?: string;
          reason?: string | null;
          scope?: string;
        };
        Relationships: [];
      };
      github_circuit_breakers: {
        Row: {
          key: string;
          last_reason: Pii<"free_text", string> | null;
          open_until: string | null;
          scope: string;
          state: string;
          trip_count: number;
          updated_at: string;
        };
        Insert: {
          key: string;
          last_reason?: string | null;
          open_until?: string | null;
          scope: string;
          state?: string;
          trip_count?: number;
          updated_at?: string;
        };
        Update: {
          key?: string;
          last_reason?: string | null;
          open_until?: string | null;
          scope?: string;
          state?: string;
          trip_count?: number;
          updated_at?: string;
        };
        Relationships: [];
      };
      github_deployments: {
        Row: {
          class_id: number;
          created_at: string;
          creator_login: Pii<"handle", string> | null;
          environment: string | null;
          github_deployment_id: number | null;
          github_deployment_status_id: number | null;
          id: number;
          payload: Pii<"free_text", Json> | null;
          repository_id: number | null;
          repository_name: Pii<"handle", string>;
          sha: string | null;
          state: string | null;
          target_url: string | null;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          creator_login?: string | null;
          environment?: string | null;
          github_deployment_id?: number | null;
          github_deployment_status_id?: number | null;
          id?: number;
          payload?: Json | null;
          repository_id?: number | null;
          repository_name: string;
          sha?: string | null;
          state?: string | null;
          target_url?: string | null;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          creator_login?: string | null;
          environment?: string | null;
          github_deployment_id?: number | null;
          github_deployment_status_id?: number | null;
          id?: number;
          payload?: Json | null;
          repository_id?: number | null;
          repository_name?: string;
          sha?: string | null;
          state?: string | null;
          target_url?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "github_deployments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "github_deployments_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          }
        ];
      };
      github_orgs: {
        Row: {
          created_at: string;
          created_by: string | null;
          default_handout_template_repo: string;
          default_solution_template_repo: string;
          org_name: string;
          permission_sync_exempt_users: Pii<"handle", string[]>;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          created_at?: string;
          created_by?: string | null;
          default_handout_template_repo?: string;
          default_solution_template_repo?: string;
          org_name: string;
          permission_sync_exempt_users?: string[];
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          created_at?: string;
          created_by?: string | null;
          default_handout_template_repo?: string;
          default_solution_template_repo?: string;
          org_name?: string;
          permission_sync_exempt_users?: string[];
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [];
      };
      gradebook_column_close_queue: {
        Row: {
          class_id: number;
          closes_at: string;
          gradebook_column_id: number;
          gradebook_id: number;
        };
        Insert: {
          class_id: number;
          closes_at: string;
          gradebook_column_id: number;
          gradebook_id: number;
        };
        Update: {
          class_id?: number;
          closes_at?: string;
          gradebook_column_id?: number;
          gradebook_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "gradebook_column_close_queue_gradebook_column_id_fkey";
            columns: ["gradebook_column_id"];
            isOneToOne: true;
            referencedRelation: "gradebook_columns";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "gradebook_column_close_queue_gradebook_id_fkey";
            columns: ["gradebook_id"];
            isOneToOne: false;
            referencedRelation: "gradebooks";
            referencedColumns: ["id"];
          }
        ];
      };
      gradebook_column_groups: {
        Row: {
          class_id: number;
          collapsed_mode: string;
          created_at: string;
          gradebook_id: number;
          id: number;
          name: string;
          summary_column_id: number | null;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          collapsed_mode?: string;
          created_at?: string;
          gradebook_id: number;
          id?: number;
          name: string;
          summary_column_id?: number | null;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          collapsed_mode?: string;
          created_at?: string;
          gradebook_id?: number;
          id?: number;
          name?: string;
          summary_column_id?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "gradebook_column_groups_gradebook_class_fkey";
            columns: ["gradebook_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "gradebooks";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "gradebook_column_groups_summary_column_fkey";
            columns: ["summary_column_id", "gradebook_id"];
            isOneToOne: false;
            referencedRelation: "gradebook_columns";
            referencedColumns: ["id", "gradebook_id"];
          }
        ];
      };
      gradebook_column_students: {
        Row: {
          class_id: number;
          created_at: string;
          gradebook_column_id: number;
          gradebook_id: number;
          id: number;
          incomplete_values: Pii<"grade", Json> | null;
          is_droppable: Pii<"grade", boolean>;
          is_excused: Pii<"grade", boolean>;
          is_missing: Pii<"grade", boolean>;
          is_private: boolean;
          is_recalculating: boolean;
          released: boolean;
          score: Pii<"grade", number> | null;
          score_override: Pii<"grade", number> | null;
          score_override_note: Pii<"free_text", string> | null;
          student_id: string;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          gradebook_column_id: number;
          gradebook_id: number;
          id?: number;
          incomplete_values?: Json | null;
          is_droppable?: boolean;
          is_excused?: boolean;
          is_missing?: boolean;
          is_private: boolean;
          is_recalculating?: boolean;
          released?: boolean;
          score?: number | null;
          score_override?: number | null;
          score_override_note?: string | null;
          student_id?: string;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          gradebook_column_id?: number;
          gradebook_id?: number;
          id?: number;
          incomplete_values?: Json | null;
          is_droppable?: boolean;
          is_excused?: boolean;
          is_missing?: boolean;
          is_private?: boolean;
          is_recalculating?: boolean;
          released?: boolean;
          score?: number | null;
          score_override?: number | null;
          score_override_note?: string | null;
          student_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "gradebook_column_students_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "gradebook_column_students_gradebook_column_id_fkey";
            columns: ["gradebook_column_id"];
            isOneToOne: false;
            referencedRelation: "gradebook_columns";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "gradebook_column_students_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "gradebook_column_students_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "gradebook_column_students_student_id_fkey1";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "gradebook_column_students_student_id_fkey1";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "gradebook_column_students_student_id_fkey1";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          }
        ];
      };
      gradebook_columns: {
        Row: {
          attempt_number: number | null;
          class_id: number;
          closes_at: string | null;
          created_at: string;
          dependencies: Json | null;
          description: string | null;
          external_data: Pii<"free_text", Json> | null;
          gradebook_id: number;
          group_id: number | null;
          id: number;
          instructor_only: boolean;
          is_locked: boolean;
          max_score: number | null;
          name: string;
          optional_for_completeness: boolean;
          pin_order: number | null;
          released: boolean;
          render_expression: string | null;
          scale: Json | null;
          score_expression: string | null;
          show_calculated_ranges: boolean;
          show_max_score: boolean;
          slug: string;
          sort_order: number | null;
          topic_id: number | null;
          updated_at: string;
        };
        Insert: {
          attempt_number?: number | null;
          class_id: number;
          closes_at?: string | null;
          created_at?: string;
          dependencies?: Json | null;
          description?: string | null;
          external_data?: Json | null;
          gradebook_id: number;
          group_id?: number | null;
          id?: number;
          instructor_only?: boolean;
          is_locked?: boolean;
          max_score?: number | null;
          name: string;
          optional_for_completeness?: boolean;
          pin_order?: number | null;
          released?: boolean;
          render_expression?: string | null;
          scale?: Json | null;
          score_expression?: string | null;
          show_calculated_ranges?: boolean;
          show_max_score?: boolean;
          slug: string;
          sort_order?: number | null;
          topic_id?: number | null;
          updated_at?: string;
        };
        Update: {
          attempt_number?: number | null;
          class_id?: number;
          closes_at?: string | null;
          created_at?: string;
          dependencies?: Json | null;
          description?: string | null;
          external_data?: Json | null;
          gradebook_id?: number;
          group_id?: number | null;
          id?: number;
          instructor_only?: boolean;
          is_locked?: boolean;
          max_score?: number | null;
          name?: string;
          optional_for_completeness?: boolean;
          pin_order?: number | null;
          released?: boolean;
          render_expression?: string | null;
          scale?: Json | null;
          score_expression?: string | null;
          show_calculated_ranges?: boolean;
          show_max_score?: boolean;
          slug?: string;
          sort_order?: number | null;
          topic_id?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "gradebook_columns_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "gradebook_columns_gradebook_id_fkey";
            columns: ["gradebook_id"];
            isOneToOne: false;
            referencedRelation: "gradebooks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "gradebook_columns_group_fkey";
            columns: ["group_id", "gradebook_id"];
            isOneToOne: false;
            referencedRelation: "gradebook_column_groups";
            referencedColumns: ["id", "gradebook_id"];
          },
          {
            foreignKeyName: "gradebook_columns_topic_fkey";
            columns: ["topic_id", "gradebook_id"];
            isOneToOne: false;
            referencedRelation: "gradebook_topics";
            referencedColumns: ["id", "gradebook_id"];
          }
        ];
      };
      gradebook_policy_binding_queue: {
        Row: {
          binding_from: string;
          budget_id: string;
          class_id: number;
          gradebook_id: number;
        };
        Insert: {
          binding_from: string;
          budget_id: string;
          class_id: number;
          gradebook_id: number;
        };
        Update: {
          binding_from?: string;
          budget_id?: string;
          class_id?: number;
          gradebook_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "gradebook_policy_binding_queue_gradebook_id_fkey";
            columns: ["gradebook_id"];
            isOneToOne: false;
            referencedRelation: "gradebooks";
            referencedColumns: ["id"];
          }
        ];
      };
      gradebook_row_recalc_state: {
        Row: {
          class_id: number;
          dirty: boolean;
          gradebook_id: number;
          is_private: boolean;
          is_recalculating: boolean;
          student_id: string;
          updated_at: string;
          version: number;
        };
        Insert: {
          class_id: number;
          dirty?: boolean;
          gradebook_id: number;
          is_private: boolean;
          is_recalculating?: boolean;
          student_id: string;
          updated_at?: string;
          version?: number;
        };
        Update: {
          class_id?: number;
          dirty?: boolean;
          gradebook_id?: number;
          is_private?: boolean;
          is_recalculating?: boolean;
          student_id?: string;
          updated_at?: string;
          version?: number;
        };
        Relationships: [];
      };
      gradebook_topics: {
        Row: {
          class_id: number;
          created_at: string;
          gradebook_id: number;
          id: number;
          name: string;
          standing_column_id: number | null;
          standing_rule: string | null;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          gradebook_id: number;
          id?: number;
          name: string;
          standing_column_id?: number | null;
          standing_rule?: string | null;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          gradebook_id?: number;
          id?: number;
          name?: string;
          standing_column_id?: number | null;
          standing_rule?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "gradebook_topics_gradebook_class_fkey";
            columns: ["gradebook_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "gradebooks";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "gradebook_topics_standing_column_fkey";
            columns: ["standing_column_id", "gradebook_id"];
            isOneToOne: false;
            referencedRelation: "gradebook_columns";
            referencedColumns: ["id", "gradebook_id"];
          }
        ];
      };
      gradebooks: {
        Row: {
          class_id: number;
          created_at: string;
          description: string | null;
          expression_prefix: string | null;
          final_grade_column: number | null;
          grading_policy: Json | null;
          id: number;
          name: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          description?: string | null;
          expression_prefix?: string | null;
          final_grade_column?: number | null;
          grading_policy?: Json | null;
          id?: number;
          name: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          description?: string | null;
          expression_prefix?: string | null;
          final_grade_column?: number | null;
          grading_policy?: Json | null;
          id?: number;
          name?: string;
        };
        Relationships: [
          {
            foreignKeyName: "gradebooks_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "gradebooks_final_grade_column_fkey";
            columns: ["final_grade_column"];
            isOneToOne: false;
            referencedRelation: "gradebook_columns";
            referencedColumns: ["id"];
          }
        ];
      };
      grader_keys: {
        Row: {
          class_id: number;
          created_at: string;
          id: number;
          key: string;
          note: Pii<"free_text", string> | null;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          id?: number;
          key?: string;
          note?: string | null;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          id?: number;
          key?: string;
          note?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "grader_keys_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      grader_links_cache: {
        Row: {
          created_at: string;
          expires_at: string;
          id: number;
          repo: string;
          sha: string;
          signed_url: string;
        };
        Insert: {
          created_at?: string;
          expires_at?: string;
          id?: number;
          repo: string;
          sha: string;
          signed_url: string;
        };
        Update: {
          created_at?: string;
          expires_at?: string;
          id?: number;
          repo?: string;
          sha?: string;
          signed_url?: string;
        };
        Relationships: [];
      };
      grader_result_output: {
        Row: {
          assignment_group_id: number | null;
          class_id: number;
          created_at: string;
          format: string;
          grader_result_id: number;
          id: number;
          output: Pii<"free_text", string>;
          student_id: string | null;
          visibility: Database["public"]["Enums"]["feedback_visibility"];
        };
        Insert: {
          assignment_group_id?: number | null;
          class_id: number;
          created_at?: string;
          format: string;
          grader_result_id: number;
          id?: number;
          output: string;
          student_id?: string | null;
          visibility: Database["public"]["Enums"]["feedback_visibility"];
        };
        Update: {
          assignment_group_id?: number | null;
          class_id?: number;
          created_at?: string;
          format?: string;
          grader_result_id?: number;
          id?: number;
          output?: string;
          student_id?: string | null;
          visibility?: Database["public"]["Enums"]["feedback_visibility"];
        };
        Relationships: [
          {
            foreignKeyName: "grader_result_output_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_output_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_output_grader_result_id_fkey";
            columns: ["grader_result_id"];
            isOneToOne: false;
            referencedRelation: "grader_results";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_output_grader_result_id_fkey";
            columns: ["grader_result_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["whatif_grader_result_id"];
          },
          {
            foreignKeyName: "grader_result_output_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_output_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      grader_result_test_output: {
        Row: {
          class_id: number;
          created_at: string;
          extra_data: Pii<"free_text", Json> | null;
          grader_result_test_id: number;
          id: number;
          output: Pii<"free_text", string>;
          output_format: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          extra_data?: Json | null;
          grader_result_test_id: number;
          id?: number;
          output: string;
          output_format: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          extra_data?: Json | null;
          grader_result_test_id?: number;
          id?: number;
          output?: string;
          output_format?: string;
        };
        Relationships: [
          {
            foreignKeyName: "grader_result_test_output_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_test_output_grader_result_test_id_fkey";
            columns: ["grader_result_test_id"];
            isOneToOne: false;
            referencedRelation: "grader_result_tests";
            referencedColumns: ["id"];
          }
        ];
      };
      grader_result_tests: {
        Row: {
          assignment_group_id: number | null;
          class_id: number;
          created_at: string;
          extra_data: Pii<"free_text", Json> | null;
          grader_result_id: number;
          id: number;
          is_released: boolean;
          max_score: number | null;
          name: string;
          name_format: string;
          output: Pii<"free_text", string> | null;
          output_format: string | null;
          part: string | null;
          score: Pii<"grade", number> | null;
          student_id: string | null;
          submission_id: number | null;
        };
        Insert: {
          assignment_group_id?: number | null;
          class_id: number;
          created_at?: string;
          extra_data?: Json | null;
          grader_result_id: number;
          id?: number;
          is_released?: boolean;
          max_score?: number | null;
          name: string;
          name_format?: string;
          output?: string | null;
          output_format?: string | null;
          part?: string | null;
          score?: number | null;
          student_id?: string | null;
          submission_id?: number | null;
        };
        Update: {
          assignment_group_id?: number | null;
          class_id?: number;
          created_at?: string;
          extra_data?: Json | null;
          grader_result_id?: number;
          id?: number;
          is_released?: boolean;
          max_score?: number | null;
          name?: string;
          name_format?: string;
          output?: string | null;
          output_format?: string | null;
          part?: string | null;
          score?: number | null;
          student_id?: string | null;
          submission_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "grader_result_tests_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_grader_result_id_fkey";
            columns: ["grader_result_id"];
            isOneToOne: false;
            referencedRelation: "grader_results";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_grader_result_id_fkey";
            columns: ["grader_result_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["whatif_grader_result_id"];
          },
          {
            foreignKeyName: "grader_result_tests_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "grader_result_tests_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "grader_result_tests_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "grader_test_results_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      grader_result_tests_hint_feedback: {
        Row: {
          class_id: number;
          comment: Pii<"free_text", string> | null;
          created_at: string;
          created_by: string;
          grader_result_tests_id: number;
          hint: Pii<"free_text", string>;
          id: number;
          submission_id: number;
          useful: boolean;
        };
        Insert: {
          class_id: number;
          comment?: string | null;
          created_at?: string;
          created_by: string;
          grader_result_tests_id: number;
          hint: string;
          id?: number;
          submission_id: number;
          useful: boolean;
        };
        Update: {
          class_id?: number;
          comment?: string | null;
          created_at?: string;
          created_by?: string;
          grader_result_tests_id?: number;
          hint?: string;
          id?: number;
          submission_id?: number;
          useful?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "grader_result_tests_hint_feedback_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_hint_feedback_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_hint_feedback_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "grader_result_tests_hint_feedback_grader_result_tests_id_fkey";
            columns: ["grader_result_tests_id"];
            isOneToOne: false;
            referencedRelation: "grader_result_tests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_hint_feedback_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_hint_feedback_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_result_tests_hint_feedback_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "grader_result_tests_hint_feedback_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      grader_results: {
        Row: {
          assignment_group_id: number | null;
          autograder_regression_test: number | null;
          class_id: number;
          created_at: string;
          errors: Pii<"free_text", Json> | null;
          execution_time: number | null;
          grader_action_sha: string | null;
          grader_sha: string | null;
          id: number;
          lint_output: Pii<"free_text", string>;
          lint_output_format: string;
          lint_passed: boolean;
          max_score: number;
          profile_id: string | null;
          rerun_for_submission_id: number | null;
          ret_code: number | null;
          score: Pii<"grade", number>;
          submission_id: number | null;
        };
        Insert: {
          assignment_group_id?: number | null;
          autograder_regression_test?: number | null;
          class_id: number;
          created_at?: string;
          errors?: Json | null;
          execution_time?: number | null;
          grader_action_sha?: string | null;
          grader_sha?: string | null;
          id?: number;
          lint_output: string;
          lint_output_format: string;
          lint_passed: boolean;
          max_score?: number;
          profile_id?: string | null;
          rerun_for_submission_id?: number | null;
          ret_code?: number | null;
          score: number;
          submission_id?: number | null;
        };
        Update: {
          assignment_group_id?: number | null;
          autograder_regression_test?: number | null;
          class_id?: number;
          created_at?: string;
          errors?: Json | null;
          execution_time?: number | null;
          grader_action_sha?: string | null;
          grader_sha?: string | null;
          id?: number;
          lint_output?: string;
          lint_output_format?: string;
          lint_passed?: boolean;
          max_score?: number;
          profile_id?: string | null;
          rerun_for_submission_id?: number | null;
          ret_code?: number | null;
          score?: number;
          submission_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "grader_results_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_autograder_regression_test_fkey";
            columns: ["autograder_regression_test"];
            isOneToOne: false;
            referencedRelation: "autograder_regression_test";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_autograder_regression_test_fkey";
            columns: ["autograder_regression_test"];
            isOneToOne: false;
            referencedRelation: "autograder_regression_test_by_grader";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_rerun_for_submission_id_fkey";
            columns: ["rerun_for_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_rerun_for_submission_id_fkey";
            columns: ["rerun_for_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_rerun_for_submission_id_fkey";
            columns: ["rerun_for_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "grader_results_rerun_for_submission_id_fkey";
            columns: ["rerun_for_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "grader_results_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: true;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: true;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "grader_results_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "grader_results_user_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grader_results_user_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      grading_conflicts: {
        Row: {
          class_id: number;
          created_at: string;
          created_by_profile_id: string;
          grader_profile_id: string;
          id: number;
          reason: Pii<"free_text", string> | null;
          student_profile_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          created_by_profile_id: string;
          grader_profile_id: string;
          id?: number;
          reason?: string | null;
          student_profile_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          created_by_profile_id?: string;
          grader_profile_id?: string;
          id?: number;
          reason?: string | null;
          student_profile_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "grading_conflicts_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grading_conflicts_created_by_profile_id_fkey";
            columns: ["created_by_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grading_conflicts_created_by_profile_id_fkey";
            columns: ["created_by_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "grading_conflicts_grader_profile_id_fkey";
            columns: ["grader_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grading_conflicts_grader_profile_id_fkey";
            columns: ["grader_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "grading_conflicts_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "grading_conflicts_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      handout_sync_shadow_results: {
        Row: {
          created_at: string;
          error: Pii<"free_text", string> | null;
          from_sha: string | null;
          id: number;
          msg_id: number;
          predicted_commit_parent: string | null;
          predicted_tree: string | null;
          repository_id: number;
          synced_repo_sha: string | null;
          to_sha: string;
          unresolved: Pii<"free_text", Json> | null;
        };
        Insert: {
          created_at?: string;
          error?: string | null;
          from_sha?: string | null;
          id?: never;
          msg_id: number;
          predicted_commit_parent?: string | null;
          predicted_tree?: string | null;
          repository_id: number;
          synced_repo_sha?: string | null;
          to_sha: string;
          unresolved?: Json | null;
        };
        Update: {
          created_at?: string;
          error?: string | null;
          from_sha?: string | null;
          id?: never;
          msg_id?: number;
          predicted_commit_parent?: string | null;
          predicted_tree?: string | null;
          repository_id?: number;
          synced_repo_sha?: string | null;
          to_sha?: string;
          unresolved?: Json | null;
        };
        Relationships: [];
      };
      help_queue_assignments: {
        Row: {
          class_id: number;
          ended_at: string | null;
          help_queue_id: number;
          id: number;
          is_active: boolean;
          max_concurrent_students: number;
          started_at: string;
          ta_profile_id: string;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          ended_at?: string | null;
          help_queue_id: number;
          id?: number;
          is_active?: boolean;
          max_concurrent_students?: number;
          started_at?: string;
          ta_profile_id: string;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          ended_at?: string | null;
          help_queue_id?: number;
          id?: number;
          is_active?: boolean;
          max_concurrent_students?: number;
          started_at?: string;
          ta_profile_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_queue_assignments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_queue_assignments_help_queue_id_fkey";
            columns: ["help_queue_id"];
            isOneToOne: false;
            referencedRelation: "help_queues";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_queue_assignments_ta_profile_id_fkey";
            columns: ["ta_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_queue_assignments_ta_profile_id_fkey";
            columns: ["ta_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      help_queue_notification_overrides: {
        Row: {
          class_id: number;
          created_at: string;
          help_queue_id: number;
          id: number;
          setting: Database["public"]["Enums"]["help_request_creation_notification"];
          updated_at: string;
          user_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          help_queue_id: number;
          id?: number;
          setting: Database["public"]["Enums"]["help_request_creation_notification"];
          updated_at?: string;
          user_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          help_queue_id?: number;
          id?: number;
          setting?: Database["public"]["Enums"]["help_request_creation_notification"];
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_queue_notification_overrides_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_queue_notification_overrides_queue_fkey";
            columns: ["help_queue_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "help_queues";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "help_queue_notification_overrides_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      help_queues: {
        Row: {
          available: boolean;
          class_id: number;
          closing_at: string | null;
          color: string | null;
          created_at: string;
          depth: number;
          description: string;
          id: number;
          is_active: boolean;
          is_demo: boolean;
          max_concurrent_requests: number | null;
          name: string;
          ordinal: number;
          queue_type: Database["public"]["Enums"]["help_queue_type"];
          updated_at: string;
        };
        Insert: {
          available?: boolean;
          class_id: number;
          closing_at?: string | null;
          color?: string | null;
          created_at?: string;
          depth: number;
          description: string;
          id?: number;
          is_active?: boolean;
          is_demo?: boolean;
          max_concurrent_requests?: number | null;
          name: string;
          ordinal?: number;
          queue_type?: Database["public"]["Enums"]["help_queue_type"];
          updated_at?: string;
        };
        Update: {
          available?: boolean;
          class_id?: number;
          closing_at?: string | null;
          color?: string | null;
          created_at?: string;
          depth?: number;
          description?: string;
          id?: number;
          is_active?: boolean;
          is_demo?: boolean;
          max_concurrent_requests?: number | null;
          name?: string;
          ordinal?: number;
          queue_type?: Database["public"]["Enums"]["help_queue_type"];
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_queues_class_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      help_request_escalations: {
        Row: {
          class_id: number;
          created_at: string;
          escalated_by: string;
          help_request_id: number;
          id: number;
          note: Pii<"free_text", string>;
          previous_assignee: string | null;
          source: Database["public"]["Enums"]["help_request_escalation_source"];
        };
        Insert: {
          class_id: number;
          created_at?: string;
          escalated_by: string;
          help_request_id: number;
          id?: number;
          note: string;
          previous_assignee?: string | null;
          source: Database["public"]["Enums"]["help_request_escalation_source"];
        };
        Update: {
          class_id?: number;
          created_at?: string;
          escalated_by?: string;
          help_request_id?: number;
          id?: number;
          note?: string;
          previous_assignee?: string | null;
          source?: Database["public"]["Enums"]["help_request_escalation_source"];
        };
        Relationships: [
          {
            foreignKeyName: "help_request_escalations_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_escalations_escalated_by_fkey";
            columns: ["escalated_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_escalations_escalated_by_fkey";
            columns: ["escalated_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "help_request_escalations_help_request_id_fkey";
            columns: ["help_request_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_escalations_previous_assignee_fkey";
            columns: ["previous_assignee"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_escalations_previous_assignee_fkey";
            columns: ["previous_assignee"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      help_request_feedback: {
        Row: {
          class_id: number;
          comment: Pii<"free_text", string> | null;
          created_at: string;
          help_request_id: number;
          id: number;
          student_profile_id: string;
          thumbs_up: boolean;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          comment?: string | null;
          created_at?: string;
          help_request_id: number;
          id?: number;
          student_profile_id: string;
          thumbs_up: boolean;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          comment?: string | null;
          created_at?: string;
          help_request_id?: number;
          id?: number;
          student_profile_id?: string;
          thumbs_up?: boolean;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_feedback_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_feedback_help_request_id_fkey";
            columns: ["help_request_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "help_request_feedback_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_feedback_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      help_request_file_references: {
        Row: {
          assignment_id: number;
          class_id: number;
          created_at: string;
          help_request_id: number;
          id: number;
          line_number: number | null;
          submission_file_id: number | null;
          submission_id: number | null;
          updated_at: string;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          created_at?: string;
          help_request_id: number;
          id?: number;
          line_number?: number | null;
          submission_file_id?: number | null;
          submission_id?: number | null;
          updated_at?: string;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          help_request_id?: number;
          id?: number;
          line_number?: number | null;
          submission_file_id?: number | null;
          submission_id?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_file_references_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_file_references_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_file_references_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_file_references_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "help_request_file_references_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_file_references_help_request_id_fkey";
            columns: ["help_request_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "help_request_file_references_submission_file_id_fkey";
            columns: ["submission_file_id"];
            isOneToOne: false;
            referencedRelation: "submission_files";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_file_references_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_file_references_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_file_references_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "help_request_file_references_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      help_request_message_read_receipts: {
        Row: {
          class_id: number;
          created_at: string;
          help_request_id: number | null;
          id: number;
          message_id: number;
          updated_at: string;
          viewer_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          help_request_id?: number | null;
          id?: number;
          message_id: number;
          updated_at?: string;
          viewer_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          help_request_id?: number | null;
          id?: number;
          message_id?: number;
          updated_at?: string;
          viewer_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_message_read_receipts_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_message_read_receipts_help_request_id_fkey";
            columns: ["help_request_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "help_request_message_read_receipts_message_id_fkey";
            columns: ["message_id"];
            isOneToOne: false;
            referencedRelation: "help_request_messages";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_message_read_receipts_viewer_id_fkey";
            columns: ["viewer_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_message_read_receipts_viewer_id_fkey";
            columns: ["viewer_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      help_request_messages: {
        Row: {
          author: string;
          class_id: number;
          created_at: string;
          help_request_id: number;
          id: number;
          instructors_only: boolean;
          is_system_message: boolean | null;
          message: Pii<"free_text", string>;
          reply_to_message_id: number | null;
          updated_at: string;
        };
        Insert: {
          author: string;
          class_id: number;
          created_at?: string;
          help_request_id: number;
          id?: number;
          instructors_only?: boolean;
          is_system_message?: boolean | null;
          message: string;
          reply_to_message_id?: number | null;
          updated_at?: string;
        };
        Update: {
          author?: string;
          class_id?: number;
          created_at?: string;
          help_request_id?: number;
          id?: number;
          instructors_only?: boolean;
          is_system_message?: boolean | null;
          message?: string;
          reply_to_message_id?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_messages_author_fkey1";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_messages_author_fkey1";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "help_request_messages_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_messages_help_request_id_fkey";
            columns: ["help_request_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "help_request_messages_reply_to_message_id_fkey";
            columns: ["reply_to_message_id"];
            isOneToOne: false;
            referencedRelation: "help_request_messages";
            referencedColumns: ["id"];
          }
        ];
      };
      help_request_moderation: {
        Row: {
          action_type: Database["public"]["Enums"]["moderation_action_type"];
          class_id: number;
          created_at: string;
          duration_minutes: number | null;
          expires_at: string | null;
          help_request_id: number;
          id: number;
          is_permanent: boolean;
          message_id: number | null;
          moderator_profile_id: string;
          reason: Pii<"free_text", string> | null;
          student_profile_id: string;
          updated_at: string;
        };
        Insert: {
          action_type: Database["public"]["Enums"]["moderation_action_type"];
          class_id: number;
          created_at?: string;
          duration_minutes?: number | null;
          expires_at?: string | null;
          help_request_id: number;
          id?: number;
          is_permanent?: boolean;
          message_id?: number | null;
          moderator_profile_id: string;
          reason?: string | null;
          student_profile_id: string;
          updated_at?: string;
        };
        Update: {
          action_type?: Database["public"]["Enums"]["moderation_action_type"];
          class_id?: number;
          created_at?: string;
          duration_minutes?: number | null;
          expires_at?: string | null;
          help_request_id?: number;
          id?: number;
          is_permanent?: boolean;
          message_id?: number | null;
          moderator_profile_id?: string;
          reason?: string | null;
          student_profile_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_moderation_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_moderation_help_request_id_fkey";
            columns: ["help_request_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_moderation_message_id_fkey";
            columns: ["message_id"];
            isOneToOne: false;
            referencedRelation: "help_request_messages";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_moderation_moderator_profile_id_fkey";
            columns: ["moderator_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_moderation_moderator_profile_id_fkey";
            columns: ["moderator_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "help_request_moderation_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_moderation_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      help_request_students: {
        Row: {
          class_id: number;
          created_at: string;
          help_request_id: number;
          id: number;
          profile_id: string;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          help_request_id: number;
          id?: number;
          profile_id: string;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          help_request_id?: number;
          id?: number;
          profile_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_students_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_students_help_request_id_fkey";
            columns: ["help_request_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "help_request_students_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_students_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      help_request_templates: {
        Row: {
          category: string;
          class_id: number;
          created_at: string;
          created_by_id: string;
          description: string | null;
          id: number;
          is_active: boolean;
          name: string;
          template_content: string;
          updated_at: string;
          usage_count: number;
        };
        Insert: {
          category: string;
          class_id: number;
          created_at?: string;
          created_by_id: string;
          description?: string | null;
          id?: number;
          is_active?: boolean;
          name: string;
          template_content: string;
          updated_at?: string;
          usage_count?: number;
        };
        Update: {
          category?: string;
          class_id?: number;
          created_at?: string;
          created_by_id?: string;
          description?: string | null;
          id?: number;
          is_active?: boolean;
          name?: string;
          template_content?: string;
          updated_at?: string;
          usage_count?: number;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_templates_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_templates_created_by_id_fkey";
            columns: ["created_by_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      help_request_watchers: {
        Row: {
          class_id: number;
          created_at: string;
          enabled: boolean;
          help_request_id: number;
          id: number;
          user_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          enabled: boolean;
          help_request_id: number;
          id?: number;
          user_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          enabled?: boolean;
          help_request_id?: number;
          id?: number;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_watchers_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_watchers_help_request_id_fkey";
            columns: ["help_request_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "help_request_watchers_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      help_request_work_sessions: {
        Row: {
          class_id: number;
          created_at: string;
          ended_at: string | null;
          help_request_id: number;
          id: number;
          longest_wait_seconds_at_start: number | null;
          notes: Pii<"free_text", string> | null;
          queue_depth_at_start: number | null;
          started_at: string;
          ta_profile_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          ended_at?: string | null;
          help_request_id: number;
          id?: number;
          longest_wait_seconds_at_start?: number | null;
          notes?: string | null;
          queue_depth_at_start?: number | null;
          started_at?: string;
          ta_profile_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          ended_at?: string | null;
          help_request_id?: number;
          id?: number;
          longest_wait_seconds_at_start?: number | null;
          notes?: string | null;
          queue_depth_at_start?: number | null;
          started_at?: string;
          ta_profile_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_request_work_sessions_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_work_sessions_help_request_id_fkey";
            columns: ["help_request_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_work_sessions_ta_profile_id_fkey";
            columns: ["ta_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_request_work_sessions_ta_profile_id_fkey";
            columns: ["ta_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      help_requests: {
        Row: {
          assignee: string | null;
          check_in_expires_at: string | null;
          class_id: number;
          created_at: string;
          created_by: string | null;
          escalation_count: number;
          followup_to: number | null;
          help_queue: number;
          id: number;
          is_private: boolean;
          is_video_live: boolean;
          last_escalated_at: string | null;
          location_type: Database["public"]["Enums"]["location_type"];
          referenced_submission_id: number | null;
          request: Pii<"free_text", string>;
          resolution_notes: Pii<"free_text", string> | null;
          resolution_status: Database["public"]["Enums"]["help_request_resolution_status"] | null;
          resolved_at: string | null;
          resolved_by: string | null;
          status: Database["public"]["Enums"]["help_request_status"];
          template_id: number | null;
          updated_at: string;
        };
        Insert: {
          assignee?: string | null;
          check_in_expires_at?: string | null;
          class_id: number;
          created_at?: string;
          created_by?: string | null;
          escalation_count?: number;
          followup_to?: number | null;
          help_queue: number;
          id?: number;
          is_private?: boolean;
          is_video_live?: boolean;
          last_escalated_at?: string | null;
          location_type?: Database["public"]["Enums"]["location_type"];
          referenced_submission_id?: number | null;
          request: string;
          resolution_notes?: string | null;
          resolution_status?: Database["public"]["Enums"]["help_request_resolution_status"] | null;
          resolved_at?: string | null;
          resolved_by?: string | null;
          status?: Database["public"]["Enums"]["help_request_status"];
          template_id?: number | null;
          updated_at?: string;
        };
        Update: {
          assignee?: string | null;
          check_in_expires_at?: string | null;
          class_id?: number;
          created_at?: string;
          created_by?: string | null;
          escalation_count?: number;
          followup_to?: number | null;
          help_queue?: number;
          id?: number;
          is_private?: boolean;
          is_video_live?: boolean;
          last_escalated_at?: string | null;
          location_type?: Database["public"]["Enums"]["location_type"];
          referenced_submission_id?: number | null;
          request?: string;
          resolution_notes?: string | null;
          resolution_status?: Database["public"]["Enums"]["help_request_resolution_status"] | null;
          resolved_at?: string | null;
          resolved_by?: string | null;
          status?: Database["public"]["Enums"]["help_request_status"];
          template_id?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "help_requests_assignee_fkey";
            columns: ["assignee"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_requests_assignee_fkey";
            columns: ["assignee"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "help_requests_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_requests_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_requests_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "help_requests_followup_to_fkey";
            columns: ["followup_to"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_requests_help_queue_fkey";
            columns: ["help_queue"];
            isOneToOne: false;
            referencedRelation: "help_queues";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_requests_referenced_submission_id_fkey";
            columns: ["referenced_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_requests_referenced_submission_id_fkey";
            columns: ["referenced_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_requests_referenced_submission_id_fkey";
            columns: ["referenced_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "help_requests_referenced_submission_id_fkey";
            columns: ["referenced_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "help_requests_resolved_by_fkey";
            columns: ["resolved_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "help_requests_resolved_by_fkey";
            columns: ["resolved_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "help_requests_template_id_fkey";
            columns: ["template_id"];
            isOneToOne: false;
            referencedRelation: "help_request_templates";
            referencedColumns: ["id"];
          }
        ];
      };
      invitations: {
        Row: {
          accepted_at: string | null;
          class_id: number;
          class_section_id: number | null;
          created_at: string;
          email: Pii<"email", string> | null;
          id: number;
          invited_by: string | null;
          lab_section_id: number | null;
          name: Pii<"name", string> | null;
          private_profile_id: string;
          public_profile_id: string;
          role: Database["public"]["Enums"]["app_role"];
          sis_managed: boolean;
          sis_user_id: Pii<"handle", number>;
          status: string;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          accepted_at?: string | null;
          class_id: number;
          class_section_id?: number | null;
          created_at?: string;
          email?: string | null;
          id?: number;
          invited_by?: string | null;
          lab_section_id?: number | null;
          name?: string | null;
          private_profile_id: string;
          public_profile_id: string;
          role: Database["public"]["Enums"]["app_role"];
          sis_managed?: boolean;
          sis_user_id: number;
          status?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          accepted_at?: string | null;
          class_id?: number;
          class_section_id?: number | null;
          created_at?: string;
          email?: string | null;
          id?: number;
          invited_by?: string | null;
          lab_section_id?: number | null;
          name?: string | null;
          private_profile_id?: string;
          public_profile_id?: string;
          role?: Database["public"]["Enums"]["app_role"];
          sis_managed?: boolean;
          sis_user_id?: number;
          status?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "fk_invitations_class_id";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "fk_invitations_class_section_id";
            columns: ["class_section_id"];
            isOneToOne: false;
            referencedRelation: "class_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "fk_invitations_invited_by";
            columns: ["invited_by"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "fk_invitations_lab_section_id";
            columns: ["lab_section_id"];
            isOneToOne: false;
            referencedRelation: "lab_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "fk_invitations_private_profile_id";
            columns: ["private_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "fk_invitations_private_profile_id";
            columns: ["private_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "fk_invitations_public_profile_id";
            columns: ["public_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "fk_invitations_public_profile_id";
            columns: ["public_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      lab_section_leaders: {
        Row: {
          class_id: number;
          created_at: string;
          id: number;
          lab_section_id: number;
          profile_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          id?: number;
          lab_section_id: number;
          profile_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          id?: number;
          lab_section_id?: number;
          profile_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "lab_section_leaders_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lab_section_leaders_lab_section_id_fkey";
            columns: ["lab_section_id"];
            isOneToOne: false;
            referencedRelation: "lab_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lab_section_leaders_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lab_section_leaders_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      lab_section_meetings: {
        Row: {
          cancelled: boolean;
          class_id: number;
          created_at: string;
          id: number;
          lab_section_id: number;
          meeting_date: string;
          notes: Pii<"free_text", string> | null;
          updated_at: string;
        };
        Insert: {
          cancelled?: boolean;
          class_id: number;
          created_at?: string;
          id?: number;
          lab_section_id: number;
          meeting_date: string;
          notes?: string | null;
          updated_at?: string;
        };
        Update: {
          cancelled?: boolean;
          class_id?: number;
          created_at?: string;
          id?: number;
          lab_section_id?: number;
          meeting_date?: string;
          notes?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "lab_section_meetings_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lab_section_meetings_lab_section_id_fkey";
            columns: ["lab_section_id"];
            isOneToOne: false;
            referencedRelation: "lab_sections";
            referencedColumns: ["id"];
          }
        ];
      };
      lab_sections: {
        Row: {
          campus: string | null;
          class_id: number;
          created_at: string;
          day_of_week: Database["public"]["Enums"]["day_of_week"] | null;
          description: string | null;
          end_time: string | null;
          id: number;
          meeting_location: string | null;
          meeting_times: string | null;
          name: string;
          sis_crn: number | null;
          start_time: string | null;
          time_zone: string | null;
          updated_at: string;
        };
        Insert: {
          campus?: string | null;
          class_id: number;
          created_at?: string;
          day_of_week?: Database["public"]["Enums"]["day_of_week"] | null;
          description?: string | null;
          end_time?: string | null;
          id?: number;
          meeting_location?: string | null;
          meeting_times?: string | null;
          name: string;
          sis_crn?: number | null;
          start_time?: string | null;
          time_zone?: string | null;
          updated_at?: string;
        };
        Update: {
          campus?: string | null;
          class_id?: number;
          created_at?: string;
          day_of_week?: Database["public"]["Enums"]["day_of_week"] | null;
          description?: string | null;
          end_time?: string | null;
          id?: number;
          meeting_location?: string | null;
          meeting_times?: string | null;
          name?: string;
          sis_crn?: number | null;
          start_time?: string | null;
          time_zone?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "lab_sections_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      live_poll_responses: {
        Row: {
          created_at: string;
          id: string;
          is_submitted: boolean;
          live_poll_id: string;
          public_profile_id: string | null;
          response: Pii<"free_text", Json>;
          submitted_at: string | null;
        };
        Insert: {
          created_at?: string;
          id?: string;
          is_submitted?: boolean;
          live_poll_id: string;
          public_profile_id?: string | null;
          response?: Json;
          submitted_at?: string | null;
        };
        Update: {
          created_at?: string;
          id?: string;
          is_submitted?: boolean;
          live_poll_id?: string;
          public_profile_id?: string | null;
          response?: Json;
          submitted_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "live_poll_responses_live_poll_id_fkey";
            columns: ["live_poll_id"];
            isOneToOne: false;
            referencedRelation: "live_polls";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "live_poll_responses_public_profile_id_fkey";
            columns: ["public_profile_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["public_profile_id"];
          }
        ];
      };
      live_polls: {
        Row: {
          class_id: number;
          created_at: string;
          created_by: string;
          deactivates_at: string | null;
          id: string;
          is_live: boolean;
          question: Json;
          require_login: boolean;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          created_by: string;
          deactivates_at?: string | null;
          id?: string;
          is_live?: boolean;
          question?: Json;
          require_login?: boolean;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          created_by?: string;
          deactivates_at?: string | null;
          id?: string;
          is_live?: boolean;
          question?: Json;
          require_login?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "live_polls_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "live_polls_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["public_profile_id"];
          }
        ];
      };
      llm_inference_usage: {
        Row: {
          account: string;
          class_id: number;
          created_at: string;
          created_by: string;
          grader_result_test_id: number;
          id: number;
          input_tokens: number;
          model: string;
          output_tokens: number;
          provider: string;
          submission_id: number;
          tags: Json;
        };
        Insert: {
          account: string;
          class_id: number;
          created_at?: string;
          created_by: string;
          grader_result_test_id: number;
          id?: number;
          input_tokens: number;
          model: string;
          output_tokens: number;
          provider: string;
          submission_id: number;
          tags?: Json;
        };
        Update: {
          account?: string;
          class_id?: number;
          created_at?: string;
          created_by?: string;
          grader_result_test_id?: number;
          id?: number;
          input_tokens?: number;
          model?: string;
          output_tokens?: number;
          provider?: string;
          submission_id?: number;
          tags?: Json;
        };
        Relationships: [
          {
            foreignKeyName: "llm_inference_usage_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "llm_inference_usage_grader_result_test_id_fkey";
            columns: ["grader_result_test_id"];
            isOneToOne: false;
            referencedRelation: "grader_result_tests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "llm_inference_usage_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "llm_inference_usage_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "llm_inference_usage_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "llm_inference_usage_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      lti_context_links: {
        Row: {
          ags_lineitems_url: string | null;
          ags_scopes: string[] | null;
          class_id: number | null;
          class_section_id: number | null;
          context_id: string;
          context_label: string | null;
          context_title: string | null;
          created_at: string;
          deployment_id: string;
          grade_sync_enabled: boolean;
          id: number;
          lab_section_id: number | null;
          last_roster_sync_at: string | null;
          last_roster_sync_message: Pii<"free_text", string> | null;
          last_roster_sync_status: string | null;
          nrps_url: string | null;
          platform_id: number;
          roster_sync_enabled: boolean;
          section_role: string;
          split_by_member_section: boolean;
          updated_at: string;
        };
        Insert: {
          ags_lineitems_url?: string | null;
          ags_scopes?: string[] | null;
          class_id?: number | null;
          class_section_id?: number | null;
          context_id: string;
          context_label?: string | null;
          context_title?: string | null;
          created_at?: string;
          deployment_id: string;
          grade_sync_enabled?: boolean;
          id?: number;
          lab_section_id?: number | null;
          last_roster_sync_at?: string | null;
          last_roster_sync_message?: string | null;
          last_roster_sync_status?: string | null;
          nrps_url?: string | null;
          platform_id: number;
          roster_sync_enabled?: boolean;
          section_role?: string;
          split_by_member_section?: boolean;
          updated_at?: string;
        };
        Update: {
          ags_lineitems_url?: string | null;
          ags_scopes?: string[] | null;
          class_id?: number | null;
          class_section_id?: number | null;
          context_id?: string;
          context_label?: string | null;
          context_title?: string | null;
          created_at?: string;
          deployment_id?: string;
          grade_sync_enabled?: boolean;
          id?: number;
          lab_section_id?: number | null;
          last_roster_sync_at?: string | null;
          last_roster_sync_message?: string | null;
          last_roster_sync_status?: string | null;
          nrps_url?: string | null;
          platform_id?: number;
          roster_sync_enabled?: boolean;
          section_role?: string;
          split_by_member_section?: boolean;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "lti_context_links_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_context_links_class_section_id_fkey";
            columns: ["class_section_id"];
            isOneToOne: false;
            referencedRelation: "class_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_context_links_deployment_fkey";
            columns: ["platform_id", "deployment_id"];
            isOneToOne: false;
            referencedRelation: "lti_deployments";
            referencedColumns: ["platform_id", "deployment_id"];
          },
          {
            foreignKeyName: "lti_context_links_lab_section_id_fkey";
            columns: ["lab_section_id"];
            isOneToOne: false;
            referencedRelation: "lab_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_context_links_platform_id_fkey";
            columns: ["platform_id"];
            isOneToOne: false;
            referencedRelation: "lti_platforms";
            referencedColumns: ["id"];
          }
        ];
      };
      lti_context_section_map: {
        Row: {
          canvas_section_name: string;
          class_section_id: number | null;
          context_link_id: number;
          created_at: string;
          id: number;
          lab_section_id: number | null;
        };
        Insert: {
          canvas_section_name: string;
          class_section_id?: number | null;
          context_link_id: number;
          created_at?: string;
          id?: never;
          lab_section_id?: number | null;
        };
        Update: {
          canvas_section_name?: string;
          class_section_id?: number | null;
          context_link_id?: number;
          created_at?: string;
          id?: never;
          lab_section_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "lti_context_section_map_class_section_id_fkey";
            columns: ["class_section_id"];
            isOneToOne: false;
            referencedRelation: "class_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_context_section_map_context_link_id_fkey";
            columns: ["context_link_id"];
            isOneToOne: false;
            referencedRelation: "lti_context_links";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_context_section_map_lab_section_id_fkey";
            columns: ["lab_section_id"];
            isOneToOne: false;
            referencedRelation: "lab_sections";
            referencedColumns: ["id"];
          }
        ];
      };
      lti_deployments: {
        Row: {
          created_at: string;
          deployment_id: string;
          id: number;
          name: string | null;
          platform_id: number;
        };
        Insert: {
          created_at?: string;
          deployment_id: string;
          id?: number;
          name?: string | null;
          platform_id: number;
        };
        Update: {
          created_at?: string;
          deployment_id?: string;
          id?: number;
          name?: string | null;
          platform_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "lti_deployments_platform_id_fkey";
            columns: ["platform_id"];
            isOneToOne: false;
            referencedRelation: "lti_platforms";
            referencedColumns: ["id"];
          }
        ];
      };
      lti_grade_sync_queue: {
        Row: {
          assignment_id: number;
          class_id: number;
          enqueued_at: string;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          enqueued_at?: string;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          enqueued_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "lti_grade_sync_queue_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_grade_sync_queue_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_grade_sync_queue_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_grade_sync_queue_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "lti_grade_sync_queue_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      lti_grade_sync_state: {
        Row: {
          assignment_id: number;
          attempts: number;
          class_id: number;
          created_at: string;
          error: Pii<"free_text", string> | null;
          id: number;
          last_attempt_at: string | null;
          line_item_id: number | null;
          lti_user_sub: Pii<"handle", string> | null;
          status: string;
          student_profile_id: string;
          synced_at: string | null;
          synced_score: Pii<"grade", number> | null;
          updated_at: string;
        };
        Insert: {
          assignment_id: number;
          attempts?: number;
          class_id: number;
          created_at?: string;
          error?: string | null;
          id?: number;
          last_attempt_at?: string | null;
          line_item_id?: number | null;
          lti_user_sub?: string | null;
          status: string;
          student_profile_id: string;
          synced_at?: string | null;
          synced_score?: number | null;
          updated_at?: string;
        };
        Update: {
          assignment_id?: number;
          attempts?: number;
          class_id?: number;
          created_at?: string;
          error?: string | null;
          id?: number;
          last_attempt_at?: string | null;
          line_item_id?: number | null;
          lti_user_sub?: string | null;
          status?: string;
          student_profile_id?: string;
          synced_at?: string | null;
          synced_score?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "lti_grade_sync_state_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_grade_sync_state_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_grade_sync_state_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_grade_sync_state_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "lti_grade_sync_state_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_grade_sync_state_line_item_id_fkey";
            columns: ["line_item_id"];
            isOneToOne: false;
            referencedRelation: "lti_line_items";
            referencedColumns: ["id"];
          }
        ];
      };
      lti_line_items: {
        Row: {
          assignment_id: number | null;
          class_id: number;
          context_link_id: number;
          created_at: string;
          gradebook_column_id: number | null;
          id: number;
          label: string | null;
          last_pushed_at: string | null;
          line_item_url: string;
          score_maximum: number | null;
          updated_at: string;
        };
        Insert: {
          assignment_id?: number | null;
          class_id: number;
          context_link_id: number;
          created_at?: string;
          gradebook_column_id?: number | null;
          id?: number;
          label?: string | null;
          last_pushed_at?: string | null;
          line_item_url: string;
          score_maximum?: number | null;
          updated_at?: string;
        };
        Update: {
          assignment_id?: number | null;
          class_id?: number;
          context_link_id?: number;
          created_at?: string;
          gradebook_column_id?: number | null;
          id?: number;
          label?: string | null;
          last_pushed_at?: string | null;
          line_item_url?: string;
          score_maximum?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "lti_line_items_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_line_items_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_line_items_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_line_items_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "lti_line_items_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_line_items_context_link_id_fkey";
            columns: ["context_link_id"];
            isOneToOne: false;
            referencedRelation: "lti_context_links";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_line_items_gradebook_column_id_fkey";
            columns: ["gradebook_column_id"];
            isOneToOne: false;
            referencedRelation: "gradebook_columns";
            referencedColumns: ["id"];
          }
        ];
      };
      lti_nonces: {
        Row: {
          created_at: string;
          expires_at: string;
          nonce: string;
        };
        Insert: {
          created_at?: string;
          expires_at: string;
          nonce: string;
        };
        Update: {
          created_at?: string;
          expires_at?: string;
          nonce?: string;
        };
        Relationships: [];
      };
      lti_platforms: {
        Row: {
          auth_login_url: string;
          client_id: string;
          created_at: string;
          enabled: boolean;
          id: number;
          issuer: string;
          jwks_url: string;
          name: string;
          token_url: string;
          updated_at: string;
        };
        Insert: {
          auth_login_url: string;
          client_id: string;
          created_at?: string;
          enabled?: boolean;
          id?: number;
          issuer: string;
          jwks_url: string;
          name: string;
          token_url: string;
          updated_at?: string;
        };
        Update: {
          auth_login_url?: string;
          client_id?: string;
          created_at?: string;
          enabled?: boolean;
          id?: number;
          issuer?: string;
          jwks_url?: string;
          name?: string;
          token_url?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      lti_tool_keys: {
        Row: {
          alg: string;
          created_at: string;
          id: number;
          kid: string;
          private_key_pem_encrypted: Pii<"free_text", string>;
          public_jwk: Json;
          retired_at: string | null;
        };
        Insert: {
          alg?: string;
          created_at?: string;
          id?: number;
          kid: string;
          private_key_pem_encrypted: string;
          public_jwk: Json;
          retired_at?: string | null;
        };
        Update: {
          alg?: string;
          created_at?: string;
          id?: number;
          kid?: string;
          private_key_pem_encrypted?: string;
          public_jwk?: Json;
          retired_at?: string | null;
        };
        Relationships: [];
      };
      lti_users: {
        Row: {
          created_at: string;
          email: Pii<"email", string> | null;
          id: number;
          lis_person_sourcedid: Pii<"handle", string> | null;
          name: Pii<"name", string> | null;
          platform_id: number;
          sub: Pii<"handle", string>;
          updated_at: string;
          user_id: string | null;
        };
        Insert: {
          created_at?: string;
          email?: string | null;
          id?: number;
          lis_person_sourcedid?: string | null;
          name?: string | null;
          platform_id: number;
          sub: string;
          updated_at?: string;
          user_id?: string | null;
        };
        Update: {
          created_at?: string;
          email?: string | null;
          id?: number;
          lis_person_sourcedid?: string | null;
          name?: string | null;
          platform_id?: number;
          sub?: string;
          updated_at?: string;
          user_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "lti_users_platform_id_fkey";
            columns: ["platform_id"];
            isOneToOne: false;
            referencedRelation: "lti_platforms";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "lti_users_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      name_generation_words: {
        Row: {
          id: number;
          is_adjective: boolean;
          is_noun: boolean;
          word: string;
        };
        Insert: {
          id?: number;
          is_adjective: boolean;
          is_noun: boolean;
          word: string;
        };
        Update: {
          id?: number;
          is_adjective?: boolean;
          is_noun?: boolean;
          word?: string;
        };
        Relationships: [];
      };
      notification_preferences: {
        Row: {
          class_id: number;
          created_at: string;
          discussion_discord_notification: Database["public"]["Enums"]["discussion_discord_notification_type"];
          discussion_notification: Database["public"]["Enums"]["discussion_notification_type"];
          help_request_creation_notification: Database["public"]["Enums"]["help_request_creation_notification"] | null;
          id: number;
          regrade_request_notification: Database["public"]["Enums"]["help_request_creation_notification"] | null;
          updated_at: string;
          user_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          discussion_discord_notification?: Database["public"]["Enums"]["discussion_discord_notification_type"];
          discussion_notification?: Database["public"]["Enums"]["discussion_notification_type"];
          help_request_creation_notification?: Database["public"]["Enums"]["help_request_creation_notification"] | null;
          id?: number;
          regrade_request_notification?: Database["public"]["Enums"]["help_request_creation_notification"] | null;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          discussion_discord_notification?: Database["public"]["Enums"]["discussion_discord_notification_type"];
          discussion_notification?: Database["public"]["Enums"]["discussion_notification_type"];
          help_request_creation_notification?: Database["public"]["Enums"]["help_request_creation_notification"] | null;
          id?: number;
          regrade_request_notification?: Database["public"]["Enums"]["help_request_creation_notification"] | null;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "notification_preferences_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "notification_preferences_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      notifications: {
        Row: {
          body: Pii<"free_text", Json>;
          class_id: number;
          created_at: string;
          id: number;
          style: string | null;
          subject: Pii<"free_text", Json>;
          updated_at: string;
          user_id: string;
          viewed_at: string | null;
        };
        Insert: {
          body: Json;
          class_id: number;
          created_at?: string;
          id?: number;
          style?: string | null;
          subject: Json;
          updated_at?: string;
          user_id: string;
          viewed_at?: string | null;
        };
        Update: {
          body?: Json;
          class_id?: number;
          created_at?: string;
          id?: number;
          style?: string | null;
          subject?: Json;
          updated_at?: string;
          user_id?: string;
          viewed_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "notifications_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "notifications_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      pending_storage_deletions: {
        Row: {
          bucket: string;
          created_at: string;
          id: number;
          storage_key: string;
          submission_id_ref: number;
        };
        Insert: {
          bucket: string;
          created_at?: string;
          id?: number;
          storage_key: string;
          submission_id_ref: number;
        };
        Update: {
          bucket?: string;
          created_at?: string;
          id?: number;
          storage_key?: string;
          submission_id_ref?: number;
        };
        Relationships: [];
      };
      permissions: {
        Row: {
          created_at: string;
          id: number;
          permission: string | null;
          user_id: string | null;
        };
        Insert: {
          created_at?: string;
          id?: number;
          permission?: string | null;
          user_id?: string | null;
        };
        Update: {
          created_at?: string;
          id?: number;
          permission?: string | null;
          user_id?: string | null;
        };
        Relationships: [];
      };
      pr_base_tree_cache: {
        Row: {
          base_sha: string;
          fetched_at: string;
          files: Json;
          upstream_repo: string;
        };
        Insert: {
          base_sha: string;
          fetched_at?: string;
          files: Json;
          upstream_repo: string;
        };
        Update: {
          base_sha?: string;
          fetched_at?: string;
          files?: Json;
          upstream_repo?: string;
        };
        Relationships: [];
      };
      proctor_check_in_events: {
        Row: {
          action: Database["public"]["Enums"]["proctor_check_in_action"];
          actor_email_snapshot: Pii<"email", string> | null;
          actor_name_snapshot: Pii<"name", string> | null;
          actor_user_id: string | null;
          assigned_seat: string | null;
          card_fingerprint: Pii<"handle", string> | null;
          course_short_name: string | null;
          created_at: string;
          exam_name: string | null;
          id: number;
          is_paper_exam: boolean | null;
          location_name: string | null;
          manual_verification_reason: Pii<"free_text", string> | null;
          method: Database["public"]["Enums"]["proctor_check_in_method"];
          outcome: string;
          outcome_code: string | null;
          prairietest_exam_uuid: string | null;
          prairietest_reservation_id: string | null;
          prairietest_session_id: string | null;
          proctor_note: Pii<"free_text", string> | null;
          student_display_name: Pii<"name", string> | null;
          student_sis_user_id: Pii<"handle", number> | null;
          student_uid: Pii<"handle", string> | null;
          testing_center_id: number;
        };
        Insert: {
          action: Database["public"]["Enums"]["proctor_check_in_action"];
          actor_email_snapshot?: string | null;
          actor_name_snapshot?: string | null;
          actor_user_id?: string | null;
          assigned_seat?: string | null;
          card_fingerprint?: string | null;
          course_short_name?: string | null;
          created_at?: string;
          exam_name?: string | null;
          id?: number;
          is_paper_exam?: boolean | null;
          location_name?: string | null;
          manual_verification_reason?: string | null;
          method: Database["public"]["Enums"]["proctor_check_in_method"];
          outcome: string;
          outcome_code?: string | null;
          prairietest_exam_uuid?: string | null;
          prairietest_reservation_id?: string | null;
          prairietest_session_id?: string | null;
          proctor_note?: string | null;
          student_display_name?: string | null;
          student_sis_user_id?: number | null;
          student_uid?: string | null;
          testing_center_id: number;
        };
        Update: {
          action?: Database["public"]["Enums"]["proctor_check_in_action"];
          actor_email_snapshot?: string | null;
          actor_name_snapshot?: string | null;
          actor_user_id?: string | null;
          assigned_seat?: string | null;
          card_fingerprint?: string | null;
          course_short_name?: string | null;
          created_at?: string;
          exam_name?: string | null;
          id?: number;
          is_paper_exam?: boolean | null;
          location_name?: string | null;
          manual_verification_reason?: string | null;
          method?: Database["public"]["Enums"]["proctor_check_in_method"];
          outcome?: string;
          outcome_code?: string | null;
          prairietest_exam_uuid?: string | null;
          prairietest_reservation_id?: string | null;
          prairietest_session_id?: string | null;
          proctor_note?: string | null;
          student_display_name?: string | null;
          student_sis_user_id?: number | null;
          student_uid?: string | null;
          testing_center_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "proctor_check_in_events_actor_user_id_fkey";
            columns: ["actor_user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "proctor_check_in_events_testing_center_id_fkey";
            columns: ["testing_center_id"];
            isOneToOne: false;
            referencedRelation: "testing_centers";
            referencedColumns: ["id"];
          }
        ];
      };
      proctor_rate_limits: {
        Row: {
          actor_user_id: string;
          endpoint: string;
          request_count: number;
          window_start: string;
        };
        Insert: {
          actor_user_id: string;
          endpoint: string;
          request_count?: number;
          window_start: string;
        };
        Update: {
          actor_user_id?: string;
          endpoint?: string;
          request_count?: number;
          window_start?: string;
        };
        Relationships: [];
      };
      proctor_staff_lookup_events: {
        Row: {
          actor_email_snapshot: Pii<"email", string> | null;
          actor_name_snapshot: Pii<"name", string> | null;
          actor_user_id: string | null;
          created_at: string;
          id: number;
          matched_user_id: string | null;
          outcome: string;
          query_kind: string;
          testing_center_id: number;
        };
        Insert: {
          actor_email_snapshot?: string | null;
          actor_name_snapshot?: string | null;
          actor_user_id?: string | null;
          created_at?: string;
          id?: number;
          matched_user_id?: string | null;
          outcome: string;
          query_kind: string;
          testing_center_id: number;
        };
        Update: {
          actor_email_snapshot?: string | null;
          actor_name_snapshot?: string | null;
          actor_user_id?: string | null;
          created_at?: string;
          id?: number;
          matched_user_id?: string | null;
          outcome?: string;
          query_kind?: string;
          testing_center_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "proctor_staff_lookup_events_actor_user_id_fkey";
            columns: ["actor_user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "proctor_staff_lookup_events_matched_user_id_fkey";
            columns: ["matched_user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "proctor_staff_lookup_events_testing_center_id_fkey";
            columns: ["testing_center_id"];
            isOneToOne: false;
            referencedRelation: "testing_centers";
            referencedColumns: ["id"];
          }
        ];
      };
      profiles: {
        Row: {
          avatar_url: Pii<"handle", string> | null;
          class_id: number;
          created_at: string;
          discussion_karma: Pii<"grade", number>;
          flair: string | null;
          flair_color: string | null;
          id: string;
          is_private_profile: boolean;
          name: Pii<"name", string> | null;
          short_name: Pii<"name", string> | null;
          sortable_name: Pii<"name", string> | null;
          time_zone: string | null;
          updated_at: string;
        };
        Insert: {
          avatar_url?: string | null;
          class_id: number;
          created_at?: string;
          discussion_karma?: number;
          flair?: string | null;
          flair_color?: string | null;
          id?: string;
          is_private_profile: boolean;
          name?: string | null;
          short_name?: string | null;
          sortable_name?: string | null;
          time_zone?: string | null;
          updated_at?: string;
        };
        Update: {
          avatar_url?: string | null;
          class_id?: number;
          created_at?: string;
          discussion_karma?: number;
          flair?: string | null;
          flair_color?: string | null;
          id?: string;
          is_private_profile?: boolean;
          name?: string | null;
          short_name?: string | null;
          sortable_name?: string | null;
          time_zone?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      push_direct_promotion_versions: {
        Row: {
          assignment_id: number;
          last_manually_selected_at: string | null;
          last_manually_selected_submission_id: number | null;
          record_only_push_events: Json;
          student_promoted_at: string | null;
          student_promotion_version: number;
          student_push_event_ids: string[];
          submitter: string;
          unstamped_push_events: Json;
          version: number;
        };
        Insert: {
          assignment_id: number;
          last_manually_selected_at?: string | null;
          last_manually_selected_submission_id?: number | null;
          record_only_push_events?: Json;
          student_promoted_at?: string | null;
          student_promotion_version?: number;
          student_push_event_ids?: string[];
          submitter: string;
          unstamped_push_events?: Json;
          version?: number;
        };
        Update: {
          assignment_id?: number;
          last_manually_selected_at?: string | null;
          last_manually_selected_submission_id?: number | null;
          record_only_push_events?: Json;
          student_promoted_at?: string | null;
          student_promotion_version?: number;
          student_push_event_ids?: string[];
          submitter?: string;
          unstamped_push_events?: Json;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "push_direct_promotion_versions_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "push_direct_promotion_versions_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "push_direct_promotion_versions_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "push_direct_promotion_versions_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          }
        ];
      };
      realtime_channel_subscriptions: {
        Row: {
          channel: string;
          class_id: number | null;
          client_id: string;
          created_at: string;
          lease_expires_at: string;
          profile_id: string | null;
          updated_at: string;
          user_id: string;
        };
        Insert: {
          channel: string;
          class_id?: number | null;
          client_id: string;
          created_at?: string;
          lease_expires_at: string;
          profile_id?: string | null;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          channel?: string;
          class_id?: number | null;
          client_id?: string;
          created_at?: string;
          lease_expires_at?: string;
          profile_id?: string | null;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [];
      };
      repositories: {
        Row: {
          assignment_group_id: number | null;
          assignment_id: number;
          class_id: number;
          created_at: string;
          creation_attempts: number;
          creation_error: Pii<"free_text", string> | null;
          desired_handout_sha: string | null;
          fork_upstream_repository: Pii<"handle", string> | null;
          git_provider: string;
          id: number;
          is_github_ready: boolean;
          last_creation_attempt_at: string | null;
          profile_id: string | null;
          provisioning_base_sha: string | null;
          provisioning_handout_sha: string | null;
          repository: Pii<"handle", string>;
          rerun_queued_at: string | null;
          sync_block_reason: Pii<"free_text", string> | null;
          sync_blocked_at: string | null;
          sync_data: Pii<"free_text", Json> | null;
          synced_handout_sha: string | null;
          synced_repo_sha: string | null;
          updated_at: string;
          verified_handout_sha: string | null;
        };
        Insert: {
          assignment_group_id?: number | null;
          assignment_id: number;
          class_id: number;
          created_at?: string;
          creation_attempts?: number;
          creation_error?: string | null;
          desired_handout_sha?: string | null;
          fork_upstream_repository?: string | null;
          git_provider?: string;
          id?: number;
          is_github_ready?: boolean;
          last_creation_attempt_at?: string | null;
          profile_id?: string | null;
          provisioning_base_sha?: string | null;
          provisioning_handout_sha?: string | null;
          repository: string;
          rerun_queued_at?: string | null;
          sync_block_reason?: string | null;
          sync_blocked_at?: string | null;
          sync_data?: Json | null;
          synced_handout_sha?: string | null;
          synced_repo_sha?: string | null;
          updated_at?: string;
          verified_handout_sha?: string | null;
        };
        Update: {
          assignment_group_id?: number | null;
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          creation_attempts?: number;
          creation_error?: string | null;
          desired_handout_sha?: string | null;
          fork_upstream_repository?: string | null;
          git_provider?: string;
          id?: number;
          is_github_ready?: boolean;
          last_creation_attempt_at?: string | null;
          profile_id?: string | null;
          provisioning_base_sha?: string | null;
          provisioning_handout_sha?: string | null;
          repository?: string;
          rerun_queued_at?: string | null;
          sync_block_reason?: string | null;
          sync_blocked_at?: string | null;
          sync_data?: Json | null;
          synced_handout_sha?: string | null;
          synced_repo_sha?: string | null;
          updated_at?: string;
          verified_handout_sha?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "repositories_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "repositories_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "repositories_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "repositories_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          },
          {
            foreignKeyName: "repositories_user_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_user_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      repository_analytics_daily: {
        Row: {
          assignment_id: number;
          class_id: number;
          commits: number;
          date: string;
          id: number;
          issue_comments: number;
          issues_closed: number;
          issues_opened: number;
          pr_review_comments: number;
          prs_opened: number;
          repository_id: number;
          updated_at: string;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          commits?: number;
          date: string;
          id?: number;
          issue_comments?: number;
          issues_closed?: number;
          issues_opened?: number;
          pr_review_comments?: number;
          prs_opened?: number;
          repository_id: number;
          updated_at?: string;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          commits?: number;
          date?: string;
          id?: number;
          issue_comments?: number;
          issues_closed?: number;
          issues_opened?: number;
          pr_review_comments?: number;
          prs_opened?: number;
          repository_id?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "repository_analytics_daily_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_daily_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_daily_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_daily_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "repository_analytics_daily_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_daily_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          }
        ];
      };
      repository_analytics_fetch_status: {
        Row: {
          assignment_id: number;
          class_id: number;
          error_message: Pii<"free_text", string> | null;
          id: number;
          last_fetched_at: string | null;
          last_requested_at: string | null;
          repository_id: number;
          status: Database["public"]["Enums"]["repo_analytics_fetch_status"];
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          error_message?: string | null;
          id?: number;
          last_fetched_at?: string | null;
          last_requested_at?: string | null;
          repository_id: number;
          status?: Database["public"]["Enums"]["repo_analytics_fetch_status"];
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          error_message?: string | null;
          id?: number;
          last_fetched_at?: string | null;
          last_requested_at?: string | null;
          repository_id?: number;
          status?: Database["public"]["Enums"]["repo_analytics_fetch_status"];
        };
        Relationships: [
          {
            foreignKeyName: "repository_analytics_fetch_status_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_fetch_status_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_fetch_status_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_fetch_status_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "repository_analytics_fetch_status_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_fetch_status_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          }
        ];
      };
      repository_analytics_items: {
        Row: {
          assignment_id: number;
          author: Pii<"handle", string> | null;
          class_id: number;
          created_date: string;
          data: Pii<"free_text", Json> | null;
          github_id: string;
          id: number;
          item_type: Database["public"]["Enums"]["repo_analytics_item_type"];
          repository_id: number;
          state: string | null;
          title: Pii<"free_text", string> | null;
          updated_at: string;
          url: string;
        };
        Insert: {
          assignment_id: number;
          author?: string | null;
          class_id: number;
          created_date: string;
          data?: Json | null;
          github_id: string;
          id?: number;
          item_type: Database["public"]["Enums"]["repo_analytics_item_type"];
          repository_id: number;
          state?: string | null;
          title?: string | null;
          updated_at?: string;
          url: string;
        };
        Update: {
          assignment_id?: number;
          author?: string | null;
          class_id?: number;
          created_date?: string;
          data?: Json | null;
          github_id?: string;
          id?: number;
          item_type?: Database["public"]["Enums"]["repo_analytics_item_type"];
          repository_id?: number;
          state?: string | null;
          title?: string | null;
          updated_at?: string;
          url?: string;
        };
        Relationships: [
          {
            foreignKeyName: "repository_analytics_items_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_items_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_items_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_items_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "repository_analytics_items_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_analytics_items_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          }
        ];
      };
      repository_analytics_repo_status: {
        Row: {
          last_commit_sha: string | null;
          last_fetched_at: string | null;
          repository_id: number;
        };
        Insert: {
          last_commit_sha?: string | null;
          last_fetched_at?: string | null;
          repository_id: number;
        };
        Update: {
          last_commit_sha?: string | null;
          last_fetched_at?: string | null;
          repository_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "repository_analytics_repo_status_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: true;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          }
        ];
      };
      repository_check_runs: {
        Row: {
          assignment_group_id: number | null;
          auto_promote_result: boolean | null;
          check_run_id: number | null;
          class_id: number;
          commit_message: Pii<"free_text", string>;
          created_at: string;
          id: number;
          is_regression_rerun: boolean | null;
          profile_id: string | null;
          repository_id: number;
          requested_grader_sha: string | null;
          sha: string;
          status: Pii<"free_text", Json>;
          target_submission_id: number | null;
          triggered_by: string | null;
        };
        Insert: {
          assignment_group_id?: number | null;
          auto_promote_result?: boolean | null;
          check_run_id?: number | null;
          class_id: number;
          commit_message: string;
          created_at?: string;
          id?: number;
          is_regression_rerun?: boolean | null;
          profile_id?: string | null;
          repository_id: number;
          requested_grader_sha?: string | null;
          sha: string;
          status: Json;
          target_submission_id?: number | null;
          triggered_by?: string | null;
        };
        Update: {
          assignment_group_id?: number | null;
          auto_promote_result?: boolean | null;
          check_run_id?: number | null;
          class_id?: number;
          commit_message?: string;
          created_at?: string;
          id?: number;
          is_regression_rerun?: boolean | null;
          profile_id?: string | null;
          repository_id?: number;
          requested_grader_sha?: string | null;
          sha?: string;
          status?: Json;
          target_submission_id?: number | null;
          triggered_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "repository_check_run_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_check_run_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_check_runs_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_check_runs_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_check_runs_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "repository_check_runs_target_submission_id_fkey";
            columns: ["target_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_check_runs_target_submission_id_fkey";
            columns: ["target_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_check_runs_target_submission_id_fkey";
            columns: ["target_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "repository_check_runs_target_submission_id_fkey";
            columns: ["target_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "repository_check_runs_triggered_by_fkey";
            columns: ["triggered_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_check_runs_triggered_by_fkey";
            columns: ["triggered_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "repository_check_runs_triggered_by_fkey1";
            columns: ["triggered_by"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "repository_check_runs_triggered_by_fkey1";
            columns: ["triggered_by"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "repository_check_runs_triggered_by_fkey1";
            columns: ["triggered_by"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          }
        ];
      };
      repository_git_leases: {
        Row: {
          acquired_at: string;
          leased_until: string;
          operation: string;
          owner_token: Pii<"free_text", string>;
          repository_id: number;
        };
        Insert: {
          acquired_at?: string;
          leased_until: string;
          operation: string;
          owner_token: string;
          repository_id: number;
        };
        Update: {
          acquired_at?: string;
          leased_until?: string;
          operation?: string;
          owner_token?: string;
          repository_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "repository_git_leases_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: true;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          }
        ];
      };
      repository_seed_jobs: {
        Row: {
          approved_recipient_profile_ids: string[];
          assignment_id: number;
          attempts: number;
          backup_branch: string | null;
          claimed_run_attempt: number | null;
          claimed_run_id: number | null;
          class_id: number;
          completed_at: string | null;
          created_at: string;
          dispatch_generation: number;
          dispatched_at: string | null;
          effective_handout_sha: string | null;
          error: Pii<"free_text", string> | null;
          expected_target_sha: string | null;
          git_provider: string;
          id: number;
          import_mode: string;
          mode: string;
          planned_result_sha: string | null;
          planned_tree_sha: string | null;
          post_seed_handout_sync_pending: boolean;
          pr_closed_numbers: number[];
          pr_closed_without_merge: boolean;
          pr_merge_left_by_sha: Json;
          pr_merge_pushed_at: string | null;
          pr_merge_sha: string | null;
          pr_number: number | null;
          pr_url: Pii<"handle", string> | null;
          push_direct_claim_token: string | null;
          push_direct_claimed_at: string | null;
          reserved_at: string | null;
          result_sha: string | null;
          resulting_submission_id: number | null;
          seed_ordered_at: string | null;
          source_default_branch: string | null;
          source_handout_sha: string | null;
          source_repository_id: number;
          source_sha: string | null;
          source_submission_id: number | null;
          status: string;
          submission_dispatch_error: Pii<"free_text", string> | null;
          submission_dispatch_status: string;
          target_branch: Pii<"handle", string> | null;
          target_default_branch: string | null;
          target_group_id: number | null;
          target_profile_id: string | null;
          target_repository_id: number | null;
          transition_id: number;
          trigger_submission: boolean;
          triggered_by_profile_id: string | null;
          triggered_by_user_id: string | null;
          updated_at: string;
          warning: Pii<"free_text", string> | null;
          yielded_to_pending_submission_id: number | null;
        };
        Insert: {
          approved_recipient_profile_ids: string[];
          assignment_id: number;
          attempts?: number;
          backup_branch?: string | null;
          claimed_run_attempt?: number | null;
          claimed_run_id?: number | null;
          class_id: number;
          completed_at?: string | null;
          created_at?: string;
          dispatch_generation?: number;
          dispatched_at?: string | null;
          effective_handout_sha?: string | null;
          error?: string | null;
          expected_target_sha?: string | null;
          git_provider: string;
          id?: number;
          import_mode?: string;
          mode: string;
          planned_result_sha?: string | null;
          planned_tree_sha?: string | null;
          post_seed_handout_sync_pending?: boolean;
          pr_closed_numbers?: number[];
          pr_closed_without_merge?: boolean;
          pr_merge_left_by_sha?: Json;
          pr_merge_pushed_at?: string | null;
          pr_merge_sha?: string | null;
          pr_number?: number | null;
          pr_url?: string | null;
          push_direct_claim_token?: string | null;
          push_direct_claimed_at?: string | null;
          reserved_at?: string | null;
          result_sha?: string | null;
          resulting_submission_id?: number | null;
          seed_ordered_at?: string | null;
          source_default_branch?: string | null;
          source_handout_sha?: string | null;
          source_repository_id: number;
          source_sha?: string | null;
          source_submission_id?: number | null;
          status: string;
          submission_dispatch_error?: string | null;
          submission_dispatch_status?: string;
          target_branch?: string | null;
          target_default_branch?: string | null;
          target_group_id?: number | null;
          target_profile_id?: string | null;
          target_repository_id?: number | null;
          transition_id: number;
          trigger_submission?: boolean;
          triggered_by_profile_id?: string | null;
          triggered_by_user_id?: string | null;
          updated_at?: string;
          warning?: string | null;
          yielded_to_pending_submission_id?: number | null;
        };
        Update: {
          approved_recipient_profile_ids?: string[];
          assignment_id?: number;
          attempts?: number;
          backup_branch?: string | null;
          claimed_run_attempt?: number | null;
          claimed_run_id?: number | null;
          class_id?: number;
          completed_at?: string | null;
          created_at?: string;
          dispatch_generation?: number;
          dispatched_at?: string | null;
          effective_handout_sha?: string | null;
          error?: string | null;
          expected_target_sha?: string | null;
          git_provider?: string;
          id?: number;
          import_mode?: string;
          mode?: string;
          planned_result_sha?: string | null;
          planned_tree_sha?: string | null;
          post_seed_handout_sync_pending?: boolean;
          pr_closed_numbers?: number[];
          pr_closed_without_merge?: boolean;
          pr_merge_left_by_sha?: Json;
          pr_merge_pushed_at?: string | null;
          pr_merge_sha?: string | null;
          pr_number?: number | null;
          pr_url?: string | null;
          push_direct_claim_token?: string | null;
          push_direct_claimed_at?: string | null;
          reserved_at?: string | null;
          result_sha?: string | null;
          resulting_submission_id?: number | null;
          seed_ordered_at?: string | null;
          source_default_branch?: string | null;
          source_handout_sha?: string | null;
          source_repository_id?: number;
          source_sha?: string | null;
          source_submission_id?: number | null;
          status?: string;
          submission_dispatch_error?: string | null;
          submission_dispatch_status?: string;
          target_branch?: string | null;
          target_default_branch?: string | null;
          target_group_id?: number | null;
          target_profile_id?: string | null;
          target_repository_id?: number | null;
          transition_id?: number;
          trigger_submission?: boolean;
          triggered_by_profile_id?: string | null;
          triggered_by_user_id?: string | null;
          updated_at?: string;
          warning?: string | null;
          yielded_to_pending_submission_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "repository_seed_jobs_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_resulting_submission_id_fkey";
            columns: ["resulting_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_resulting_submission_id_fkey";
            columns: ["resulting_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_resulting_submission_id_fkey";
            columns: ["resulting_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "repository_seed_jobs_resulting_submission_id_fkey";
            columns: ["resulting_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "repository_seed_jobs_source_repository_id_fkey";
            columns: ["source_repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_source_submission_id_fkey";
            columns: ["source_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_source_submission_id_fkey";
            columns: ["source_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_source_submission_id_fkey";
            columns: ["source_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "repository_seed_jobs_source_submission_id_fkey";
            columns: ["source_submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "repository_seed_jobs_target_group_id_fkey";
            columns: ["target_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_target_profile_id_fkey";
            columns: ["target_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_target_profile_id_fkey";
            columns: ["target_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_target_repository_id_fkey";
            columns: ["target_repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_transition_id_fkey";
            columns: ["transition_id"];
            isOneToOne: false;
            referencedRelation: "assignment_group_transitions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_triggered_by_profile_id_fkey";
            columns: ["triggered_by_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repository_seed_jobs_triggered_by_profile_id_fkey";
            columns: ["triggered_by_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      review_assignment_rubric_parts: {
        Row: {
          class_id: number;
          created_at: string;
          id: number;
          review_assignment_id: number;
          rubric_part_id: number;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          id?: number;
          review_assignment_id: number;
          rubric_part_id: number;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          id?: number;
          review_assignment_id?: number;
          rubric_part_id?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "review_assignment_rubric_parts_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignment_rubric_parts_review_assignment_id_fkey";
            columns: ["review_assignment_id"];
            isOneToOne: false;
            referencedRelation: "review_assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignment_rubric_parts_rubric_part_id_fkey";
            columns: ["rubric_part_id"];
            isOneToOne: false;
            referencedRelation: "rubric_parts";
            referencedColumns: ["id"];
          }
        ];
      };
      review_assignment_upcoming_reminders: {
        Row: {
          class_id: number;
          reminded_assignee_profile_id: string;
          reminded_due_date: string;
          review_assignment_id: number;
          sent_at: string;
        };
        Insert: {
          class_id: number;
          reminded_assignee_profile_id: string;
          reminded_due_date: string;
          review_assignment_id: number;
          sent_at?: string;
        };
        Update: {
          class_id?: number;
          reminded_assignee_profile_id?: string;
          reminded_due_date?: string;
          review_assignment_id?: number;
          sent_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "review_assignment_upcoming_re_reminded_assignee_profile_id_fkey";
            columns: ["reminded_assignee_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignment_upcoming_re_reminded_assignee_profile_id_fkey";
            columns: ["reminded_assignee_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "review_assignment_upcoming_reminders_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignment_upcoming_reminders_review_assignment_id_fkey";
            columns: ["review_assignment_id"];
            isOneToOne: true;
            referencedRelation: "review_assignments";
            referencedColumns: ["id"];
          }
        ];
      };
      review_assignments: {
        Row: {
          assignee_profile_id: string;
          assignment_id: number;
          class_id: number;
          completed_at: string | null;
          completed_by: string | null;
          created_at: string;
          due_date: string;
          hard_deadline: boolean;
          id: number;
          max_allowable_late_tokens: number;
          release_date: string | null;
          rubric_id: number;
          submission_id: number;
          submission_review_id: number;
          updated_at: string;
        };
        Insert: {
          assignee_profile_id: string;
          assignment_id: number;
          class_id: number;
          completed_at?: string | null;
          completed_by?: string | null;
          created_at?: string;
          due_date: string;
          hard_deadline?: boolean;
          id?: number;
          max_allowable_late_tokens?: number;
          release_date?: string | null;
          rubric_id: number;
          submission_id: number;
          submission_review_id: number;
          updated_at?: string;
        };
        Update: {
          assignee_profile_id?: string;
          assignment_id?: number;
          class_id?: number;
          completed_at?: string | null;
          completed_by?: string | null;
          created_at?: string;
          due_date?: string;
          hard_deadline?: boolean;
          id?: number;
          max_allowable_late_tokens?: number;
          release_date?: string | null;
          rubric_id?: number;
          submission_id?: number;
          submission_review_id?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "review_assignments_assignee_profile_id_fkey";
            columns: ["assignee_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_assignee_profile_id_fkey";
            columns: ["assignee_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "review_assignments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "review_assignments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_completed_by_fkey";
            columns: ["completed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_completed_by_fkey";
            columns: ["completed_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "review_assignments_rubric_id_fkey";
            columns: ["rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "review_assignments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "review_assignments_submission_review_id_fkey";
            columns: ["submission_review_id"];
            isOneToOne: false;
            referencedRelation: "submission_reviews";
            referencedColumns: ["id"];
          }
        ];
      };
      revoked_token_ids: {
        Row: {
          revoked_at: string;
          token_id: string;
        };
        Insert: {
          revoked_at?: string;
          token_id: string;
        };
        Update: {
          revoked_at?: string;
          token_id?: string;
        };
        Relationships: [];
      };
      role_capabilities: {
        Row: {
          capability: string;
          role_id: number;
        };
        Insert: {
          capability: string;
          role_id: number;
        };
        Update: {
          capability?: string;
          role_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "role_capabilities_capability_fkey";
            columns: ["capability"];
            isOneToOne: false;
            referencedRelation: "capabilities";
            referencedColumns: ["name"];
          },
          {
            foreignKeyName: "role_capabilities_role_id_fkey";
            columns: ["role_id"];
            isOneToOne: false;
            referencedRelation: "class_roles";
            referencedColumns: ["id"];
          }
        ];
      };
      rubric_check_references: {
        Row: {
          assignment_id: number;
          class_id: number;
          created_at: string;
          id: number;
          referenced_rubric_check_id: number;
          referencing_rubric_check_id: number;
          rubric_id: number;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          created_at?: string;
          id?: number;
          referenced_rubric_check_id: number;
          referencing_rubric_check_id: number;
          rubric_id: number;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          id?: number;
          referenced_rubric_check_id?: number;
          referencing_rubric_check_id?: number;
          rubric_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "rubric_check_references_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_check_references_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_check_references_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_check_references_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "rubric_check_references_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_check_references_referenced_rubric_check_id_fkey";
            columns: ["referenced_rubric_check_id"];
            isOneToOne: false;
            referencedRelation: "rubric_checks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_check_references_referencing_rubric_check_id_fkey";
            columns: ["referencing_rubric_check_id"];
            isOneToOne: false;
            referencedRelation: "rubric_checks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_check_references_rubric_id_fkey";
            columns: ["rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          }
        ];
      };
      rubric_checks: {
        Row: {
          annotation_target: string | null;
          artifact: string | null;
          assignment_id: number;
          class_id: number;
          created_at: string;
          data: Json | null;
          description: string | null;
          exam_question_id: number | null;
          file: string | null;
          group: string | null;
          id: number;
          is_annotation: boolean;
          is_comment_required: boolean;
          is_required: boolean;
          kpi_category: Database["public"]["Enums"]["repo_analytics_kpi_category"] | null;
          max_annotations: number | null;
          name: string;
          ordinal: number;
          points: number;
          rubric_criteria_id: number;
          rubric_id: number;
          student_visibility: Database["public"]["Enums"]["rubric_check_student_visibility"];
        };
        Insert: {
          annotation_target?: string | null;
          artifact?: string | null;
          assignment_id: number;
          class_id: number;
          created_at?: string;
          data?: Json | null;
          description?: string | null;
          exam_question_id?: number | null;
          file?: string | null;
          group?: string | null;
          id?: number;
          is_annotation: boolean;
          is_comment_required?: boolean;
          is_required?: boolean;
          kpi_category?: Database["public"]["Enums"]["repo_analytics_kpi_category"] | null;
          max_annotations?: number | null;
          name: string;
          ordinal: number;
          points: number;
          rubric_criteria_id: number;
          rubric_id: number;
          student_visibility?: Database["public"]["Enums"]["rubric_check_student_visibility"];
        };
        Update: {
          annotation_target?: string | null;
          artifact?: string | null;
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          data?: Json | null;
          description?: string | null;
          exam_question_id?: number | null;
          file?: string | null;
          group?: string | null;
          id?: number;
          is_annotation?: boolean;
          is_comment_required?: boolean;
          is_required?: boolean;
          kpi_category?: Database["public"]["Enums"]["repo_analytics_kpi_category"] | null;
          max_annotations?: number | null;
          name?: string;
          ordinal?: number;
          points?: number;
          rubric_criteria_id?: number;
          rubric_id?: number;
          student_visibility?: Database["public"]["Enums"]["rubric_check_student_visibility"];
        };
        Relationships: [
          {
            foreignKeyName: "rubric_checks_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_checks_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_checks_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_checks_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "rubric_checks_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_checks_exam_question_id_fkey";
            columns: ["exam_question_id"];
            isOneToOne: false;
            referencedRelation: "exam_questions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_checks_rubric_criteria_id_fkey";
            columns: ["rubric_criteria_id"];
            isOneToOne: false;
            referencedRelation: "rubric_criteria";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_checks_rubric_id_fkey";
            columns: ["rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          }
        ];
      };
      rubric_criteria: {
        Row: {
          assignment_id: number;
          class_id: number;
          created_at: string;
          data: Json | null;
          description: string | null;
          exam_question_id: number | null;
          id: number;
          is_additive: boolean;
          is_deduction_only: boolean;
          max_checks_per_submission: number | null;
          min_checks_per_submission: number | null;
          name: string;
          ordinal: number;
          rubric_id: number;
          rubric_part_id: number;
          total_points: number;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          created_at?: string;
          data?: Json | null;
          description?: string | null;
          exam_question_id?: number | null;
          id?: number;
          is_additive: boolean;
          is_deduction_only?: boolean;
          max_checks_per_submission?: number | null;
          min_checks_per_submission?: number | null;
          name: string;
          ordinal?: number;
          rubric_id: number;
          rubric_part_id: number;
          total_points: number;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          data?: Json | null;
          description?: string | null;
          exam_question_id?: number | null;
          id?: number;
          is_additive?: boolean;
          is_deduction_only?: boolean;
          max_checks_per_submission?: number | null;
          min_checks_per_submission?: number | null;
          name?: string;
          ordinal?: number;
          rubric_id?: number;
          rubric_part_id?: number;
          total_points?: number;
        };
        Relationships: [
          {
            foreignKeyName: "rubric_criteria_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_criteria_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_criteria_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_criteria_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "rubric_criteria_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_criteria_exam_question_id_fkey";
            columns: ["exam_question_id"];
            isOneToOne: false;
            referencedRelation: "exam_questions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_criteria_rubric_id_fkey";
            columns: ["rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_criteria_rubric_part_id_fkey";
            columns: ["rubric_part_id"];
            isOneToOne: false;
            referencedRelation: "rubric_parts";
            referencedColumns: ["id"];
          }
        ];
      };
      rubric_parts: {
        Row: {
          assignment_id: number;
          class_id: number;
          created_at: string;
          data: Json | null;
          description: string | null;
          exam_question_id: number | null;
          id: number;
          is_assign_to_student: boolean;
          is_individual_grading: boolean;
          name: string;
          ordinal: number;
          rubric_id: number;
        };
        Insert: {
          assignment_id: number;
          class_id: number;
          created_at?: string;
          data?: Json | null;
          description?: string | null;
          exam_question_id?: number | null;
          id?: number;
          is_assign_to_student?: boolean;
          is_individual_grading?: boolean;
          name: string;
          ordinal: number;
          rubric_id: number;
        };
        Update: {
          assignment_id?: number;
          class_id?: number;
          created_at?: string;
          data?: Json | null;
          description?: string | null;
          exam_question_id?: number | null;
          id?: number;
          is_assign_to_student?: boolean;
          is_individual_grading?: boolean;
          name?: string;
          ordinal?: number;
          rubric_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "rubric_parts_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_parts_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_parts_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_parts_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "rubric_parts_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_parts_exam_question_id_fkey";
            columns: ["exam_question_id"];
            isOneToOne: false;
            referencedRelation: "exam_questions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubric_parts_rubric_id_fkey";
            columns: ["rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          }
        ];
      };
      rubrics: {
        Row: {
          assignment_id: number;
          cap_score_to_assignment_points: boolean;
          class_id: number;
          created_at: string;
          description: string | null;
          hide_unless_assigned: boolean;
          id: number;
          is_private: boolean;
          name: string;
          review_round: Database["public"]["Enums"]["review_round"] | null;
        };
        Insert: {
          assignment_id: number;
          cap_score_to_assignment_points?: boolean;
          class_id: number;
          created_at?: string;
          description?: string | null;
          hide_unless_assigned?: boolean;
          id?: number;
          is_private?: boolean;
          name: string;
          review_round?: Database["public"]["Enums"]["review_round"] | null;
        };
        Update: {
          assignment_id?: number;
          cap_score_to_assignment_points?: boolean;
          class_id?: number;
          created_at?: string;
          description?: string | null;
          hide_unless_assigned?: boolean;
          id?: number;
          is_private?: boolean;
          name?: string;
          review_round?: Database["public"]["Enums"]["review_round"] | null;
        };
        Relationships: [
          {
            foreignKeyName: "assignment_rubric_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubrics_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubrics_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubrics_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "rubrics_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          }
        ];
      };
      sis_sync_status: {
        Row: {
          course_id: number;
          course_section_id: number | null;
          created_at: string;
          id: number;
          lab_section_id: number | null;
          last_sync_message: Pii<"free_text", string> | null;
          last_sync_status: string | null;
          last_sync_time: string | null;
          sync_enabled: boolean;
        };
        Insert: {
          course_id: number;
          course_section_id?: number | null;
          created_at?: string;
          id?: number;
          lab_section_id?: number | null;
          last_sync_message?: string | null;
          last_sync_status?: string | null;
          last_sync_time?: string | null;
          sync_enabled?: boolean;
        };
        Update: {
          course_id?: number;
          course_section_id?: number | null;
          created_at?: string;
          id?: number;
          lab_section_id?: number | null;
          last_sync_message?: string | null;
          last_sync_status?: string | null;
          last_sync_time?: string | null;
          sync_enabled?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "sis_sync_status_course_id_fkey";
            columns: ["course_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "sis_sync_status_course_section_id_fkey";
            columns: ["course_section_id"];
            isOneToOne: false;
            referencedRelation: "class_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "sis_sync_status_lab_section_id_fkey";
            columns: ["lab_section_id"];
            isOneToOne: false;
            referencedRelation: "lab_sections";
            referencedColumns: ["id"];
          }
        ];
      };
      student_deadline_extensions: {
        Row: {
          class_id: number;
          created_at: string;
          hours: Pii<"grade", number>;
          id: number;
          includes_lab: boolean;
          student_id: string;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          hours: number;
          id?: number;
          includes_lab?: boolean;
          student_id: string;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          hours?: number;
          id?: number;
          includes_lab?: boolean;
          student_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "student_deadline_extensions_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_deadline_extensions_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_deadline_extensions_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      student_flashcard_deck_progress: {
        Row: {
          card_id: number;
          class_id: number;
          created_at: string;
          first_answered_correctly_at: string | null;
          is_mastered: boolean;
          last_answered_correctly_at: string | null;
          student_id: string;
          updated_at: string | null;
        };
        Insert: {
          card_id: number;
          class_id: number;
          created_at?: string;
          first_answered_correctly_at?: string | null;
          is_mastered?: boolean;
          last_answered_correctly_at?: string | null;
          student_id: string;
          updated_at?: string | null;
        };
        Update: {
          card_id?: number;
          class_id?: number;
          created_at?: string;
          first_answered_correctly_at?: string | null;
          is_mastered?: boolean;
          last_answered_correctly_at?: string | null;
          student_id?: string;
          updated_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "student_flashcard_deck_progress_card_id_fkey";
            columns: ["card_id"];
            isOneToOne: false;
            referencedRelation: "flashcards";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_flashcard_deck_progress_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_flashcard_deck_progress_student_id_fkey";
            columns: ["student_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      student_help_activity: {
        Row: {
          activity_description: Pii<"free_text", string> | null;
          activity_type: Database["public"]["Enums"]["student_help_activity_type"];
          class_id: number;
          created_at: string;
          help_request_id: number;
          id: number;
          student_profile_id: string;
          updated_at: string;
        };
        Insert: {
          activity_description?: string | null;
          activity_type: Database["public"]["Enums"]["student_help_activity_type"];
          class_id: number;
          created_at?: string;
          help_request_id: number;
          id?: number;
          student_profile_id: string;
          updated_at?: string;
        };
        Update: {
          activity_description?: string | null;
          activity_type?: Database["public"]["Enums"]["student_help_activity_type"];
          class_id?: number;
          created_at?: string;
          help_request_id?: number;
          id?: number;
          student_profile_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "student_help_activity_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_help_activity_help_request_id_fkey";
            columns: ["help_request_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_help_activity_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_help_activity_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      student_karma_notes: {
        Row: {
          class_id: number;
          created_at: string;
          created_by_id: string;
          id: number;
          internal_notes: Pii<"free_text", string> | null;
          karma_score: Pii<"grade", number>;
          last_activity_at: string | null;
          student_profile_id: string;
          updated_at: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          created_by_id: string;
          id?: number;
          internal_notes?: string | null;
          karma_score?: number;
          last_activity_at?: string | null;
          student_profile_id: string;
          updated_at?: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          created_by_id?: string;
          id?: number;
          internal_notes?: string | null;
          karma_score?: number;
          last_activity_at?: string | null;
          student_profile_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "student_karma_notes_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_karma_notes_created_by_id_fkey";
            columns: ["created_by_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "student_karma_notes_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "student_karma_notes_student_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      submission_artifact_comments: {
        Row: {
          author: string;
          class_id: number;
          comment: Pii<"free_text", string>;
          created_at: string;
          deleted_at: string | null;
          edited_at: string | null;
          edited_by: string | null;
          eventually_visible: boolean;
          id: number;
          points: Pii<"grade", number> | null;
          points_source: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id: number | null;
          released: boolean;
          rubric_check_id: number | null;
          submission_artifact_id: number;
          submission_id: number;
          submission_review_id: number | null;
          target_student_profile_id: string | null;
          updated_at: string;
        };
        Insert: {
          author: string;
          class_id: number;
          comment: string;
          created_at?: string;
          deleted_at?: string | null;
          edited_at?: string | null;
          edited_by?: string | null;
          eventually_visible?: boolean;
          id?: number;
          points?: number | null;
          points_source?: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id?: number | null;
          released?: boolean;
          rubric_check_id?: number | null;
          submission_artifact_id: number;
          submission_id: number;
          submission_review_id?: number | null;
          target_student_profile_id?: string | null;
          updated_at?: string;
        };
        Update: {
          author?: string;
          class_id?: number;
          comment?: string;
          created_at?: string;
          deleted_at?: string | null;
          edited_at?: string | null;
          edited_by?: string | null;
          eventually_visible?: boolean;
          id?: number;
          points?: number | null;
          points_source?: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id?: number | null;
          released?: boolean;
          rubric_check_id?: number | null;
          submission_artifact_id?: number;
          submission_id?: number;
          submission_review_id?: number | null;
          target_student_profile_id?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "submission_artifact_comments_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_author_fkey1";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_author_fkey1";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_class_id_fkey1";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_regrade_request_id_fkey";
            columns: ["regrade_request_id"];
            isOneToOne: false;
            referencedRelation: "submission_regrade_requests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_rubric_check_id_fkey";
            columns: ["rubric_check_id"];
            isOneToOne: false;
            referencedRelation: "rubric_checks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_rubric_check_id_fkey1";
            columns: ["rubric_check_id"];
            isOneToOne: false;
            referencedRelation: "rubric_checks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_artifact_id_fkey";
            columns: ["submission_artifact_id"];
            isOneToOne: false;
            referencedRelation: "submission_artifacts";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_id_fkey1";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_id_fkey1";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_id_fkey1";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_id_fkey1";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_review_id_fkey";
            columns: ["submission_review_id"];
            isOneToOne: false;
            referencedRelation: "submission_reviews";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_submission_review_id_fkey1";
            columns: ["submission_review_id"];
            isOneToOne: false;
            referencedRelation: "submission_reviews";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_target_student_profile_id_fkey";
            columns: ["target_student_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifact_comments_target_student_profile_id_fkey";
            columns: ["target_student_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      submission_artifacts: {
        Row: {
          assignment_group_id: number | null;
          autograder_regression_test_id: number | null;
          class_id: number;
          created_at: string;
          data: Pii<"free_text", Json> | null;
          id: number;
          name: string;
          profile_id: string | null;
          submission_file_id: number | null;
          submission_id: number;
        };
        Insert: {
          assignment_group_id?: number | null;
          autograder_regression_test_id?: number | null;
          class_id: number;
          created_at?: string;
          data?: Json | null;
          id?: number;
          name: string;
          profile_id?: string | null;
          submission_file_id?: number | null;
          submission_id: number;
        };
        Update: {
          assignment_group_id?: number | null;
          autograder_regression_test_id?: number | null;
          class_id?: number;
          created_at?: string;
          data?: Json | null;
          id?: number;
          name?: string;
          profile_id?: string | null;
          submission_file_id?: number | null;
          submission_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "submission_artifacts_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifacts_autograder_regression_test_id_fkey";
            columns: ["autograder_regression_test_id"];
            isOneToOne: false;
            referencedRelation: "autograder_regression_test";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifacts_autograder_regression_test_id_fkey";
            columns: ["autograder_regression_test_id"];
            isOneToOne: false;
            referencedRelation: "autograder_regression_test_by_grader";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifacts_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifacts_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifacts_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_artifacts_submission_file_id_fkey";
            columns: ["submission_file_id"];
            isOneToOne: false;
            referencedRelation: "submission_files";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifacts_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifacts_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_artifacts_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_artifacts_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      submission_comments: {
        Row: {
          author: string;
          class_id: number;
          comment: Pii<"free_text", string>;
          created_at: string;
          deleted_at: string | null;
          edited_at: string | null;
          edited_by: string | null;
          eventually_visible: boolean;
          id: number;
          points: Pii<"grade", number> | null;
          points_source: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id: number | null;
          released: boolean;
          rubric_check_id: number | null;
          submission_id: number;
          submission_review_id: number | null;
          target_student_profile_id: string | null;
          updated_at: string;
        };
        Insert: {
          author: string;
          class_id: number;
          comment: string;
          created_at?: string;
          deleted_at?: string | null;
          edited_at?: string | null;
          edited_by?: string | null;
          eventually_visible?: boolean;
          id?: number;
          points?: number | null;
          points_source?: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id?: number | null;
          released?: boolean;
          rubric_check_id?: number | null;
          submission_id: number;
          submission_review_id?: number | null;
          target_student_profile_id?: string | null;
          updated_at?: string;
        };
        Update: {
          author?: string;
          class_id?: number;
          comment?: string;
          created_at?: string;
          deleted_at?: string | null;
          edited_at?: string | null;
          edited_by?: string | null;
          eventually_visible?: boolean;
          id?: number;
          points?: number | null;
          points_source?: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id?: number | null;
          released?: boolean;
          rubric_check_id?: number | null;
          submission_id?: number;
          submission_review_id?: number | null;
          target_student_profile_id?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "submission_comments_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_comments_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_comments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_comments_regrade_request_id_fkey";
            columns: ["regrade_request_id"];
            isOneToOne: false;
            referencedRelation: "submission_regrade_requests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_comments_rubric_check_id_fkey";
            columns: ["rubric_check_id"];
            isOneToOne: false;
            referencedRelation: "rubric_checks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_comments_submission_review_id_fkey";
            columns: ["submission_review_id"];
            isOneToOne: false;
            referencedRelation: "submission_reviews";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_comments_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_comments_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_comments_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_comments_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_comments_target_student_profile_id_fkey";
            columns: ["target_student_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_comments_target_student_profile_id_fkey";
            columns: ["target_student_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      submission_file_comments: {
        Row: {
          author: string;
          class_id: number;
          comment: Pii<"free_text", string>;
          created_at: string;
          deleted_at: string | null;
          edited_at: string | null;
          edited_by: string | null;
          eventually_visible: boolean;
          id: number;
          line: number;
          points: Pii<"grade", number> | null;
          points_source: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id: number | null;
          released: boolean;
          rubric_check_id: number | null;
          submission_file_id: number;
          submission_id: number;
          submission_review_id: number | null;
          target_student_profile_id: string | null;
          updated_at: string;
        };
        Insert: {
          author: string;
          class_id: number;
          comment: string;
          created_at?: string;
          deleted_at?: string | null;
          edited_at?: string | null;
          edited_by?: string | null;
          eventually_visible?: boolean;
          id?: number;
          line: number;
          points?: number | null;
          points_source?: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id?: number | null;
          released?: boolean;
          rubric_check_id?: number | null;
          submission_file_id: number;
          submission_id: number;
          submission_review_id?: number | null;
          target_student_profile_id?: string | null;
          updated_at?: string;
        };
        Update: {
          author?: string;
          class_id?: number;
          comment?: string;
          created_at?: string;
          deleted_at?: string | null;
          edited_at?: string | null;
          edited_by?: string | null;
          eventually_visible?: boolean;
          id?: number;
          line?: number;
          points?: number | null;
          points_source?: Database["public"]["Enums"]["rubric_comment_points_source"] | null;
          regrade_request_id?: number | null;
          released?: boolean;
          rubric_check_id?: number | null;
          submission_file_id?: number;
          submission_id?: number;
          submission_review_id?: number | null;
          target_student_profile_id?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "submission_file_comments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_comments_regrade_request_id_fkey";
            columns: ["regrade_request_id"];
            isOneToOne: false;
            referencedRelation: "submission_regrade_requests";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_comments_rubric_check_id_fkey";
            columns: ["rubric_check_id"];
            isOneToOne: false;
            referencedRelation: "rubric_checks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_comments_submission_review_id_fkey";
            columns: ["submission_review_id"];
            isOneToOne: false;
            referencedRelation: "submission_reviews";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_comments_target_student_profile_id_fkey";
            columns: ["target_student_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_comments_target_student_profile_id_fkey";
            columns: ["target_student_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_file_lcomments_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_lcomments_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_file_lcomments_submission_files_id_fkey";
            columns: ["submission_file_id"];
            isOneToOne: false;
            referencedRelation: "submission_files";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_lcomments_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_lcomments_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_lcomments_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_file_lcomments_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      submission_file_symbol_index: {
        Row: {
          assignment_group_id: number | null;
          class_id: number;
          indexed_at: string;
          language: string;
          profile_id: string | null;
          submission_file_id: number;
          submission_id: number;
          symbols: Pii<"free_text", Json>;
        };
        Insert: {
          assignment_group_id?: number | null;
          class_id: number;
          indexed_at?: string;
          language: string;
          profile_id?: string | null;
          submission_file_id: number;
          submission_id: number;
          symbols?: Json;
        };
        Update: {
          assignment_group_id?: number | null;
          class_id?: number;
          indexed_at?: string;
          language?: string;
          profile_id?: string | null;
          submission_file_id?: number;
          submission_id?: number;
          symbols?: Json;
        };
        Relationships: [
          {
            foreignKeyName: "submission_file_symbol_index_class_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_symbol_index_file_fkey";
            columns: ["submission_file_id"];
            isOneToOne: true;
            referencedRelation: "submission_files";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_symbol_index_group_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_symbol_index_profile_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_symbol_index_profile_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_file_symbol_index_submission_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_symbol_index_submission_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_file_symbol_index_submission_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_file_symbol_index_submission_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      submission_files: {
        Row: {
          assignment_group_id: number | null;
          class_id: number;
          contents: Pii<"free_text", string> | null;
          created_at: string;
          file_size: number | null;
          id: number;
          is_binary: boolean;
          mime_type: string | null;
          name: Pii<"free_text", string>;
          profile_id: string | null;
          storage_key: string | null;
          submission_id: number;
        };
        Insert: {
          assignment_group_id?: number | null;
          class_id: number;
          contents?: string | null;
          created_at?: string;
          file_size?: number | null;
          id?: number;
          is_binary?: boolean;
          mime_type?: string | null;
          name: string;
          profile_id?: string | null;
          storage_key?: string | null;
          submission_id: number;
        };
        Update: {
          assignment_group_id?: number | null;
          class_id?: number;
          contents?: string | null;
          created_at?: string;
          file_size?: number | null;
          id?: number;
          is_binary?: boolean;
          mime_type?: string | null;
          name?: string;
          profile_id?: string | null;
          storage_key?: string | null;
          submission_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "submission_files_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_files_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_files_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "submission_files_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "submission_files_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          },
          {
            foreignKeyName: "submission_files_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_files_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_files_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_files_submissions_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_files_user_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_files_user_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      submission_ingestion_leases: {
        Row: {
          lease_token: string;
          leased_at: string;
          submission_id: number;
        };
        Insert: {
          lease_token: string;
          leased_at?: string;
          submission_id: number;
        };
        Update: {
          lease_token?: string;
          leased_at?: string;
          submission_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "submission_ingestion_leases_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: true;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_ingestion_leases_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: true;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_ingestion_leases_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_ingestion_leases_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      submission_ingestion_pending_backfill: {
        Row: {
          marked_at: string;
          migration: string;
          submission_id: number;
        };
        Insert: {
          marked_at?: string;
          migration: string;
          submission_id: number;
        };
        Update: {
          marked_at?: string;
          migration?: string;
          submission_id?: number;
        };
        Relationships: [];
      };
      submission_ordinal_counters: {
        Row: {
          assignment_group_id: number;
          assignment_id: number;
          next_ordinal: number;
          profile_id: string;
          updated_at: string;
        };
        Insert: {
          assignment_group_id?: number;
          assignment_id: number;
          next_ordinal?: number;
          profile_id?: string;
          updated_at?: string;
        };
        Update: {
          assignment_group_id?: number;
          assignment_id?: number;
          next_ordinal?: number;
          profile_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "submission_ordinal_counters_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_ordinal_counters_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_ordinal_counters_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_ordinal_counters_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          }
        ];
      };
      submission_pr_links: {
        Row: {
          assignment_group_id: number | null;
          assignment_id: number;
          class_id: number;
          confirmed: boolean;
          created_at: string;
          id: number;
          pr_number: number;
          pr_repo: Pii<"handle", string>;
          profile_id: string | null;
        };
        Insert: {
          assignment_group_id?: number | null;
          assignment_id: number;
          class_id: number;
          confirmed?: boolean;
          created_at?: string;
          id?: number;
          pr_number: number;
          pr_repo: string;
          profile_id?: string | null;
        };
        Update: {
          assignment_group_id?: number | null;
          assignment_id?: number;
          class_id?: number;
          confirmed?: boolean;
          created_at?: string;
          id?: number;
          pr_number?: number;
          pr_repo?: string;
          profile_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "submission_pr_links_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_pr_links_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_pr_links_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_pr_links_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_pr_links_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "submission_pr_links_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_pr_links_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_pr_links_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      submission_regrade_request_comments: {
        Row: {
          assignment_id: number;
          author: string;
          class_id: number;
          comment: Pii<"free_text", string>;
          created_at: string;
          id: number;
          submission_id: number;
          submission_regrade_request_id: number;
          updated_at: string;
        };
        Insert: {
          assignment_id: number;
          author: string;
          class_id: number;
          comment: string;
          created_at?: string;
          id?: number;
          submission_id: number;
          submission_regrade_request_id: number;
          updated_at?: string;
        };
        Update: {
          assignment_id?: number;
          author?: string;
          class_id?: number;
          comment?: string;
          created_at?: string;
          id?: number;
          submission_id?: number;
          submission_regrade_request_id?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "submission_regrade_request_comments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_author_fkey";
            columns: ["author"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_regrade_request_comments_submission_regrade_request_";
            columns: ["submission_regrade_request_id"];
            isOneToOne: false;
            referencedRelation: "submission_regrade_requests";
            referencedColumns: ["id"];
          }
        ];
      };
      submission_regrade_requests: {
        Row: {
          assignee: string;
          assignment_id: number;
          class_id: number;
          closed_at: string | null;
          closed_by: string | null;
          closed_points: Pii<"grade", number> | null;
          created_at: string;
          created_by: string;
          escalated_at: string | null;
          escalated_by: string | null;
          id: number;
          initial_points: Pii<"grade", number> | null;
          last_commented_at: string | null;
          last_commented_by: string | null;
          last_updated_at: string;
          opened_at: string | null;
          resolution_reason: string | null;
          resolved_at: string | null;
          resolved_by: string | null;
          resolved_points: Pii<"grade", number> | null;
          rubric_check_id: number | null;
          status: Database["public"]["Enums"]["regrade_status"];
          submission_artifact_comment_id: number | null;
          submission_comment_id: number | null;
          submission_file_comment_id: number | null;
          submission_id: number;
          submission_review_id: number | null;
          updated_at: string;
        };
        Insert: {
          assignee: string;
          assignment_id: number;
          class_id: number;
          closed_at?: string | null;
          closed_by?: string | null;
          closed_points?: number | null;
          created_at?: string;
          created_by: string;
          escalated_at?: string | null;
          escalated_by?: string | null;
          id?: number;
          initial_points?: number | null;
          last_commented_at?: string | null;
          last_commented_by?: string | null;
          last_updated_at?: string;
          opened_at?: string | null;
          resolution_reason?: string | null;
          resolved_at?: string | null;
          resolved_by?: string | null;
          resolved_points?: number | null;
          rubric_check_id?: number | null;
          status: Database["public"]["Enums"]["regrade_status"];
          submission_artifact_comment_id?: number | null;
          submission_comment_id?: number | null;
          submission_file_comment_id?: number | null;
          submission_id: number;
          submission_review_id?: number | null;
          updated_at?: string;
        };
        Update: {
          assignee?: string;
          assignment_id?: number;
          class_id?: number;
          closed_at?: string | null;
          closed_by?: string | null;
          closed_points?: number | null;
          created_at?: string;
          created_by?: string;
          escalated_at?: string | null;
          escalated_by?: string | null;
          id?: number;
          initial_points?: number | null;
          last_commented_at?: string | null;
          last_commented_by?: string | null;
          last_updated_at?: string;
          opened_at?: string | null;
          resolution_reason?: string | null;
          resolved_at?: string | null;
          resolved_by?: string | null;
          resolved_points?: number | null;
          rubric_check_id?: number | null;
          status?: Database["public"]["Enums"]["regrade_status"];
          submission_artifact_comment_id?: number | null;
          submission_comment_id?: number | null;
          submission_file_comment_id?: number | null;
          submission_id?: number;
          submission_review_id?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "submission_regrade_requests_assignee_fkey";
            columns: ["assignee"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_assignee_fkey";
            columns: ["assignee"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_closed_by_fkey";
            columns: ["closed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_closed_by_fkey";
            columns: ["closed_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_last_commented_by_fkey";
            columns: ["last_commented_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_last_commented_by_fkey";
            columns: ["last_commented_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_rubric_check_id_fkey";
            columns: ["rubric_check_id"];
            isOneToOne: false;
            referencedRelation: "rubric_checks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submission_artifact_comment_id_fkey";
            columns: ["submission_artifact_comment_id"];
            isOneToOne: false;
            referencedRelation: "submission_artifact_comments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submission_comment_id_fkey";
            columns: ["submission_comment_id"];
            isOneToOne: false;
            referencedRelation: "submission_comments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submission_file_comment_id_fkey";
            columns: ["submission_file_comment_id"];
            isOneToOne: false;
            referencedRelation: "submission_file_comments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submission_review_id_fkey";
            columns: ["submission_review_id"];
            isOneToOne: false;
            referencedRelation: "submission_reviews";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submitted_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_regrade_requests_submitted_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      submission_reviews: {
        Row: {
          checked_at: string | null;
          checked_by: string | null;
          class_id: number;
          completed_at: string | null;
          completed_by: string | null;
          created_at: string;
          grader: string | null;
          id: number;
          individual_scores: Pii<"grade", Json> | null;
          meta_grader: string | null;
          name: string;
          per_student_grading_shared_base: Pii<"grade", number> | null;
          per_student_grading_totals: Pii<"grade", Json> | null;
          per_student_tweak_notes: Pii<"free_text", Json> | null;
          per_student_tweaks: Pii<"grade", Json> | null;
          released: boolean;
          rubric_id: number;
          rubric_part_student_assignments: Pii<"free_text", Json> | null;
          submission_id: number;
          total_autograde_score: Pii<"grade", number>;
          total_score: Pii<"grade", number>;
          tweak: Pii<"grade", number>;
          tweak_note: Pii<"free_text", string> | null;
          updated_at: string;
        };
        Insert: {
          checked_at?: string | null;
          checked_by?: string | null;
          class_id: number;
          completed_at?: string | null;
          completed_by?: string | null;
          created_at?: string;
          grader?: string | null;
          id?: number;
          individual_scores?: Json | null;
          meta_grader?: string | null;
          name: string;
          per_student_grading_shared_base?: number | null;
          per_student_grading_totals?: Json | null;
          per_student_tweak_notes?: Json | null;
          per_student_tweaks?: Json | null;
          released?: boolean;
          rubric_id: number;
          rubric_part_student_assignments?: Json | null;
          submission_id: number;
          total_autograde_score?: number;
          total_score: number;
          tweak: number;
          tweak_note?: string | null;
          updated_at?: string;
        };
        Update: {
          checked_at?: string | null;
          checked_by?: string | null;
          class_id?: number;
          completed_at?: string | null;
          completed_by?: string | null;
          created_at?: string;
          grader?: string | null;
          id?: number;
          individual_scores?: Json | null;
          meta_grader?: string | null;
          name?: string;
          per_student_grading_shared_base?: number | null;
          per_student_grading_totals?: Json | null;
          per_student_tweak_notes?: Json | null;
          per_student_tweaks?: Json | null;
          released?: boolean;
          rubric_id?: number;
          rubric_part_student_assignments?: Json | null;
          submission_id?: number;
          total_autograde_score?: number;
          total_score?: number;
          tweak?: number;
          tweak_note?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "submission_reviews_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_completed_by_fkey";
            columns: ["completed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_completed_by_fkey";
            columns: ["completed_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_reviews_grader_fkey";
            columns: ["grader"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_grader_fkey";
            columns: ["grader"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_reviews_meta_grader_fkey";
            columns: ["meta_grader"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_meta_grader_fkey";
            columns: ["meta_grader"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_reviews_rubric_id_fkey";
            columns: ["rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "submission_reviews_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      submissions: {
        Row: {
          activate_on_ingestion_complete: boolean;
          assignment_group_id: number | null;
          assignment_id: number;
          base_sha: string | null;
          class_id: number;
          created_at: string;
          grading_review_id: number | null;
          head_sha: string | null;
          id: number;
          ingestion_claimed_at: string | null;
          ingestion_leased_at: string | null;
          ingestion_pending: boolean;
          is_active: boolean;
          is_empty_submission: boolean;
          is_not_graded: boolean;
          is_staged: boolean;
          ordinal: number;
          pr_number: number | null;
          pr_state: string | null;
          profile_id: string | null;
          released: string | null;
          repository: Pii<"handle", string> | null;
          repository_check_run_id: number | null;
          repository_id: number | null;
          run_attempt: number;
          run_number: number;
          seed_job_id: number | null;
          sha: string | null;
          staff_triggered: boolean;
          staged_generation: number | null;
          submitted_via: string | null;
          yielded_seed_fallback_job_id: number | null;
        };
        Insert: {
          activate_on_ingestion_complete?: boolean;
          assignment_group_id?: number | null;
          assignment_id: number;
          base_sha?: string | null;
          class_id: number;
          created_at?: string;
          grading_review_id?: number | null;
          head_sha?: string | null;
          id?: number;
          ingestion_claimed_at?: string | null;
          ingestion_leased_at?: string | null;
          ingestion_pending?: boolean;
          is_active?: boolean;
          is_empty_submission?: boolean;
          is_not_graded?: boolean;
          is_staged?: boolean;
          ordinal?: number;
          pr_number?: number | null;
          pr_state?: string | null;
          profile_id?: string | null;
          released?: string | null;
          repository?: string | null;
          repository_check_run_id?: number | null;
          repository_id?: number | null;
          run_attempt: number;
          run_number: number;
          seed_job_id?: number | null;
          sha?: string | null;
          staff_triggered?: boolean;
          staged_generation?: number | null;
          submitted_via?: string | null;
          yielded_seed_fallback_job_id?: number | null;
        };
        Update: {
          activate_on_ingestion_complete?: boolean;
          assignment_group_id?: number | null;
          assignment_id?: number;
          base_sha?: string | null;
          class_id?: number;
          created_at?: string;
          grading_review_id?: number | null;
          head_sha?: string | null;
          id?: number;
          ingestion_claimed_at?: string | null;
          ingestion_leased_at?: string | null;
          ingestion_pending?: boolean;
          is_active?: boolean;
          is_empty_submission?: boolean;
          is_not_graded?: boolean;
          is_staged?: boolean;
          ordinal?: number;
          pr_number?: number | null;
          pr_state?: string | null;
          profile_id?: string | null;
          released?: string | null;
          repository?: string | null;
          repository_check_run_id?: number | null;
          repository_id?: number | null;
          run_attempt?: number;
          run_number?: number;
          seed_job_id?: number | null;
          sha?: string | null;
          staff_triggered?: boolean;
          staged_generation?: number | null;
          submitted_via?: string | null;
          yielded_seed_fallback_job_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "submissio_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissio_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissio_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissio_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "submissio_user_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissio_user_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submissions_assignment_group_id_fkey";
            columns: ["assignment_group_id"];
            isOneToOne: false;
            referencedRelation: "assignment_groups";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissions_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissions_grading_review_id_fkey";
            columns: ["grading_review_id"];
            isOneToOne: false;
            referencedRelation: "submission_reviews";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissions_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "submissions_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "submissions_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          },
          {
            foreignKeyName: "submissions_repository_check_run_id_fkey";
            columns: ["repository_check_run_id"];
            isOneToOne: false;
            referencedRelation: "repository_check_runs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissions_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissions_seed_job_id_fkey";
            columns: ["seed_job_id"];
            isOneToOne: false;
            referencedRelation: "repository_seed_jobs";
            referencedColumns: ["id"];
          }
        ];
      };
      survey_assignments: {
        Row: {
          class_id: number;
          created_at: string;
          id: string;
          profile_id: string;
          survey_id: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          id?: string;
          profile_id: string;
          survey_id: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          id?: string;
          profile_id?: string;
          survey_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "survey_assignments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_assignments_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_assignments_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "survey_assignments_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          }
        ];
      };
      survey_responses: {
        Row: {
          created_at: string;
          deleted_at: string | null;
          draft_seq: number | null;
          draft_session: string | null;
          id: string;
          is_submitted: boolean;
          profile_id: string;
          response: Pii<"free_text", Json>;
          submitted_at: string | null;
          survey_id: string;
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          deleted_at?: string | null;
          draft_seq?: number | null;
          draft_session?: string | null;
          id?: string;
          is_submitted?: boolean;
          profile_id: string;
          response?: Json;
          submitted_at?: string | null;
          survey_id: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          deleted_at?: string | null;
          draft_seq?: number | null;
          draft_session?: string | null;
          id?: string;
          is_submitted?: boolean;
          profile_id?: string;
          response?: Json;
          submitted_at?: string | null;
          survey_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "survey_responses_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_responses_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "survey_responses_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          }
        ];
      };
      survey_series: {
        Row: {
          class_id: number;
          created_at: string;
          created_by: string | null;
          description: string | null;
          id: string;
          name: string;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          created_by?: string | null;
          description?: string | null;
          id?: string;
          name: string;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          created_by?: string | null;
          description?: string | null;
          id?: string;
          name?: string;
        };
        Relationships: [
          {
            foreignKeyName: "survey_series_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_series_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_series_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      survey_templates: {
        Row: {
          class_id: number;
          created_at: string;
          created_by: string;
          description: string;
          id: string;
          scope: Database["public"]["Enums"]["template_scope"];
          template: Json;
          title: string;
          updated_at: string;
          version: number;
        };
        Insert: {
          class_id: number;
          created_at?: string;
          created_by: string;
          description?: string;
          id?: string;
          scope?: Database["public"]["Enums"]["template_scope"];
          template?: Json;
          title: string;
          updated_at?: string;
          version?: number;
        };
        Update: {
          class_id?: number;
          created_at?: string;
          created_by?: string;
          description?: string;
          id?: string;
          scope?: Database["public"]["Enums"]["template_scope"];
          template?: Json;
          title?: string;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "survey_templates_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_templates_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_templates_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      surveys: {
        Row: {
          allow_response_editing: boolean;
          analytics_config: Json | null;
          assigned_to_all: boolean;
          assignment_id: number | null;
          available_at: string | null;
          class_id: number;
          created_at: string;
          created_by: string;
          deleted_at: string | null;
          description: string | null;
          due_date: string | null;
          id: string;
          json: Json;
          series_id: string | null;
          series_ordinal: number | null;
          status: Database["public"]["Enums"]["survey_status"];
          survey_id: string;
          title: string;
          type: Database["public"]["Enums"]["survey_type"];
          updated_at: string;
          validation_errors: string | null;
          version: number;
        };
        Insert: {
          allow_response_editing?: boolean;
          analytics_config?: Json | null;
          assigned_to_all?: boolean;
          assignment_id?: number | null;
          available_at?: string | null;
          class_id: number;
          created_at?: string;
          created_by: string;
          deleted_at?: string | null;
          description?: string | null;
          due_date?: string | null;
          id?: string;
          json?: Json;
          series_id?: string | null;
          series_ordinal?: number | null;
          status?: Database["public"]["Enums"]["survey_status"];
          survey_id?: string;
          title: string;
          type?: Database["public"]["Enums"]["survey_type"];
          updated_at?: string;
          validation_errors?: string | null;
          version?: number;
        };
        Update: {
          allow_response_editing?: boolean;
          analytics_config?: Json | null;
          assigned_to_all?: boolean;
          assignment_id?: number | null;
          available_at?: string | null;
          class_id?: number;
          created_at?: string;
          created_by?: string;
          deleted_at?: string | null;
          description?: string | null;
          due_date?: string | null;
          id?: string;
          json?: Json;
          series_id?: string | null;
          series_ordinal?: number | null;
          status?: Database["public"]["Enums"]["survey_status"];
          survey_id?: string;
          title?: string;
          type?: Database["public"]["Enums"]["survey_type"];
          updated_at?: string;
          validation_errors?: string | null;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "surveys_assignment_id_fkey";
            columns: ["assignment_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "surveys_assignment_id_fkey";
            columns: ["assignment_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "surveys_assignment_id_fkey";
            columns: ["assignment_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "surveys_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "surveys_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "surveys_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "surveys_series_id_fkey";
            columns: ["series_id"];
            isOneToOne: false;
            referencedRelation: "survey_series";
            referencedColumns: ["id"];
          }
        ];
      };
      system_settings: {
        Row: {
          created_at: string;
          created_by: string | null;
          key: string;
          updated_at: string;
          updated_by: string | null;
          value: Pii<"free_text", Json>;
        };
        Insert: {
          created_at?: string;
          created_by?: string | null;
          key: string;
          updated_at?: string;
          updated_by?: string | null;
          value?: Json;
        };
        Update: {
          created_at?: string;
          created_by?: string | null;
          key?: string;
          updated_at?: string;
          updated_by?: string | null;
          value?: Json;
        };
        Relationships: [
          {
            foreignKeyName: "system_settings_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "system_settings_updated_by_fkey";
            columns: ["updated_by"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      tags: {
        Row: {
          class_id: number;
          color: string;
          created_at: string;
          creator_id: string;
          id: string;
          name: Pii<"free_text", string>;
          profile_id: string;
          updated_at: string;
          visible: boolean;
        };
        Insert: {
          class_id: number;
          color: string;
          created_at?: string;
          creator_id?: string;
          id?: string;
          name: string;
          profile_id: string;
          updated_at?: string;
          visible: boolean;
        };
        Update: {
          class_id?: number;
          color?: string;
          created_at?: string;
          creator_id?: string;
          id?: string;
          name?: string;
          profile_id?: string;
          updated_at?: string;
          visible?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "tags_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "tags_creator_fkey";
            columns: ["creator_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "tags_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "tags_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      testing_center_api_lookup_events: {
        Row: {
          card_fingerprint: Pii<"handle", string> | null;
          created_at: string;
          id: number;
          outcome: string;
          outcome_code: string;
          photo_returned: boolean;
          request_ip: Pii<"handle", unknown>;
          student_sis_user_id: Pii<"handle", number> | null;
          student_uid: Pii<"handle", string> | null;
          testing_center_id: number;
          token_id: string;
        };
        Insert: {
          card_fingerprint?: string | null;
          created_at?: string;
          id?: number;
          outcome: string;
          outcome_code: string;
          photo_returned?: boolean;
          request_ip?: unknown;
          student_sis_user_id?: number | null;
          student_uid?: string | null;
          testing_center_id: number;
          token_id: string;
        };
        Update: {
          card_fingerprint?: string | null;
          created_at?: string;
          id?: number;
          outcome?: string;
          outcome_code?: string;
          photo_returned?: boolean;
          request_ip?: unknown;
          student_sis_user_id?: number | null;
          student_uid?: string | null;
          testing_center_id?: number;
          token_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "testing_center_api_lookup_events_testing_center_id_fkey";
            columns: ["testing_center_id"];
            isOneToOne: false;
            referencedRelation: "testing_centers";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "testing_center_api_lookup_events_token_id_fkey";
            columns: ["token_id"];
            isOneToOne: false;
            referencedRelation: "testing_center_api_tokens";
            referencedColumns: ["id"];
          }
        ];
      };
      testing_center_api_tokens: {
        Row: {
          allow_photo: boolean;
          allowed_cidrs: unknown[] | null;
          created_at: string;
          created_by: string | null;
          id: string;
          label: Pii<"free_text", string>;
          last_used_at: string | null;
          revoked_at: string | null;
          revoked_by: string | null;
          testing_center_id: number;
          token_hash: string;
          token_prefix: string;
        };
        Insert: {
          allow_photo?: boolean;
          allowed_cidrs?: unknown[] | null;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          label: string;
          last_used_at?: string | null;
          revoked_at?: string | null;
          revoked_by?: string | null;
          testing_center_id: number;
          token_hash: string;
          token_prefix: string;
        };
        Update: {
          allow_photo?: boolean;
          allowed_cidrs?: unknown[] | null;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          label?: string;
          last_used_at?: string | null;
          revoked_at?: string | null;
          revoked_by?: string | null;
          testing_center_id?: number;
          token_hash?: string;
          token_prefix?: string;
        };
        Relationships: [
          {
            foreignKeyName: "testing_center_api_tokens_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "testing_center_api_tokens_revoked_by_fkey";
            columns: ["revoked_by"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "testing_center_api_tokens_testing_center_id_fkey";
            columns: ["testing_center_id"];
            isOneToOne: false;
            referencedRelation: "testing_centers";
            referencedColumns: ["id"];
          }
        ];
      };
      testing_center_staff: {
        Row: {
          assigned_by: string | null;
          created_at: string;
          disabled: boolean;
          id: number;
          role: Database["public"]["Enums"]["testing_center_staff_role"];
          testing_center_id: number;
          updated_at: string;
          user_id: string;
        };
        Insert: {
          assigned_by?: string | null;
          created_at?: string;
          disabled?: boolean;
          id?: number;
          role?: Database["public"]["Enums"]["testing_center_staff_role"];
          testing_center_id: number;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          assigned_by?: string | null;
          created_at?: string;
          disabled?: boolean;
          id?: number;
          role?: Database["public"]["Enums"]["testing_center_staff_role"];
          testing_center_id?: number;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "testing_center_staff_assigned_by_fkey";
            columns: ["assigned_by"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          },
          {
            foreignKeyName: "testing_center_staff_testing_center_id_fkey";
            columns: ["testing_center_id"];
            isOneToOne: false;
            referencedRelation: "testing_centers";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "testing_center_staff_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      testing_centers: {
        Row: {
          allow_late_check_in: boolean;
          check_in_lead_minutes: number;
          created_at: string;
          enabled: boolean;
          hid_config: Json;
          id: number;
          locations_config: Json;
          name: string;
          photo_idle_clear_seconds: number;
          prairietest_base_url: string;
          prairietest_center_id: string;
          prairietest_token_key: string | null;
          slug: string;
          time_zone: string;
          updated_at: string;
        };
        Insert: {
          allow_late_check_in?: boolean;
          check_in_lead_minutes?: number;
          created_at?: string;
          enabled?: boolean;
          hid_config?: Json;
          id?: number;
          locations_config?: Json;
          name: string;
          photo_idle_clear_seconds?: number;
          prairietest_base_url?: string;
          prairietest_center_id: string;
          prairietest_token_key?: string | null;
          slug: string;
          time_zone?: string;
          updated_at?: string;
        };
        Update: {
          allow_late_check_in?: boolean;
          check_in_lead_minutes?: number;
          created_at?: string;
          enabled?: boolean;
          hid_config?: Json;
          id?: number;
          locations_config?: Json;
          name?: string;
          photo_idle_clear_seconds?: number;
          prairietest_base_url?: string;
          prairietest_center_id?: string;
          prairietest_token_key?: string | null;
          slug?: string;
          time_zone?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      user_privileges: {
        Row: {
          class_id: number;
          class_role_id: number | null;
          private_profile_id: string | null;
          public_profile_id: string | null;
          role: Database["public"]["Enums"]["app_role"];
          user_id: string;
        };
        Insert: {
          class_id: number;
          class_role_id?: number | null;
          private_profile_id?: string | null;
          public_profile_id?: string | null;
          role: Database["public"]["Enums"]["app_role"];
          user_id: string;
        };
        Update: {
          class_id?: number;
          class_role_id?: number | null;
          private_profile_id?: string | null;
          public_profile_id?: string | null;
          role?: Database["public"]["Enums"]["app_role"];
          user_id?: string;
        };
        Relationships: [];
      };
      user_roles: {
        Row: {
          canvas_id: Pii<"handle", number> | null;
          class_id: number;
          class_role_id: number;
          class_section_id: number | null;
          disabled: boolean;
          github_org_confirmed: boolean | null;
          github_org_left_at: string | null;
          id: number;
          invitation_date: string | null;
          invitation_id: number | null;
          lab_section_id: number | null;
          private_profile_id: string;
          public_profile_id: string;
          role: Database["public"]["Enums"]["app_role"];
          sis_sync_opt_out: boolean;
          updated_at: string;
          user_id: string;
        };
        Insert: {
          canvas_id?: number | null;
          class_id: number;
          class_role_id?: number;
          class_section_id?: number | null;
          disabled?: boolean;
          github_org_confirmed?: boolean | null;
          github_org_left_at?: string | null;
          id?: number;
          invitation_date?: string | null;
          invitation_id?: number | null;
          lab_section_id?: number | null;
          private_profile_id: string;
          public_profile_id: string;
          role: Database["public"]["Enums"]["app_role"];
          sis_sync_opt_out?: boolean;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          canvas_id?: number | null;
          class_id?: number;
          class_role_id?: number;
          class_section_id?: number | null;
          disabled?: boolean;
          github_org_confirmed?: boolean | null;
          github_org_left_at?: string | null;
          id?: number;
          invitation_date?: string | null;
          invitation_id?: number | null;
          lab_section_id?: number | null;
          private_profile_id?: string;
          public_profile_id?: string;
          role?: Database["public"]["Enums"]["app_role"];
          sis_sync_opt_out?: boolean;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "fk_user_roles_invitation_id";
            columns: ["invitation_id"];
            isOneToOne: false;
            referencedRelation: "invitations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_class_role_fkey";
            columns: ["class_role_id", "class_id"];
            isOneToOne: false;
            referencedRelation: "class_roles";
            referencedColumns: ["id", "class_id"];
          },
          {
            foreignKeyName: "user_roles_class_section_id_fkey";
            columns: ["class_section_id"];
            isOneToOne: false;
            referencedRelation: "class_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_lab_section_id_fkey";
            columns: ["lab_section_id"];
            isOneToOne: false;
            referencedRelation: "lab_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_private_profile_id_fkey";
            columns: ["private_profile_id"];
            isOneToOne: true;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_private_profile_id_fkey";
            columns: ["private_profile_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "user_roles_public_profile_id_fkey";
            columns: ["public_profile_id"];
            isOneToOne: true;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_public_profile_id_fkey";
            columns: ["public_profile_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "user_roles_user_id_fkey1";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      user_whats_new_seen: {
        Row: {
          item: string;
          seen_at: string;
          user_id: string;
        };
        Insert: {
          item: string;
          seen_at?: string;
          user_id?: string;
        };
        Update: {
          item?: string;
          seen_at?: string;
          user_id?: string;
        };
        Relationships: [];
      };
      users: {
        Row: {
          avatar_url: Pii<"handle", string> | null;
          created_at: string;
          discord_id: Pii<"handle", string> | null;
          discord_username: Pii<"handle", string> | null;
          email: Pii<"email", string> | null;
          github_user_id: Pii<"handle", string> | null;
          github_username: Pii<"handle", string> | null;
          last_github_user_sync: string | null;
          name: Pii<"name", string> | null;
          preferences: Pii<"free_text", Json>;
          sis_user_id: Pii<"handle", number> | null;
          user_id: string;
        };
        Insert: {
          avatar_url?: string | null;
          created_at?: string;
          discord_id?: string | null;
          discord_username?: string | null;
          email?: string | null;
          github_user_id?: string | null;
          github_username?: string | null;
          last_github_user_sync?: string | null;
          name?: string | null;
          preferences?: Json;
          sis_user_id?: number | null;
          user_id?: string;
        };
        Update: {
          avatar_url?: string | null;
          created_at?: string;
          discord_id?: string | null;
          discord_username?: string | null;
          email?: string | null;
          github_user_id?: string | null;
          github_username?: string | null;
          last_github_user_sync?: string | null;
          name?: string | null;
          preferences?: Json;
          sis_user_id?: number | null;
          user_id?: string;
        };
        Relationships: [];
      };
      video_meeting_session_users: {
        Row: {
          chime_attendee_id: string | null;
          class_id: number;
          created_at: string;
          id: number;
          joined_at: string;
          left_at: string | null;
          private_profile_id: string;
          video_meeting_session_id: number;
        };
        Insert: {
          chime_attendee_id?: string | null;
          class_id: number;
          created_at?: string;
          id?: number;
          joined_at?: string;
          left_at?: string | null;
          private_profile_id: string;
          video_meeting_session_id: number;
        };
        Update: {
          chime_attendee_id?: string | null;
          class_id?: number;
          created_at?: string;
          id?: number;
          joined_at?: string;
          left_at?: string | null;
          private_profile_id?: string;
          video_meeting_session_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "video_meeting_session_users_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "video_meeting_session_users_private_profile_id_fkey";
            columns: ["private_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "video_meeting_session_users_private_profile_id_fkey";
            columns: ["private_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "video_meeting_session_users_video_meeting_session_id_fkey";
            columns: ["video_meeting_session_id"];
            isOneToOne: false;
            referencedRelation: "video_meeting_sessions";
            referencedColumns: ["id"];
          }
        ];
      };
      video_meeting_sessions: {
        Row: {
          chime_meeting_id: string | null;
          class_id: number;
          created_at: string;
          ended: string | null;
          help_request_id: number;
          id: number;
          started: string | null;
        };
        Insert: {
          chime_meeting_id?: string | null;
          class_id: number;
          created_at?: string;
          ended?: string | null;
          help_request_id: number;
          id?: number;
          started?: string | null;
        };
        Update: {
          chime_meeting_id?: string | null;
          class_id?: number;
          created_at?: string;
          ended?: string | null;
          help_request_id?: number;
          id?: number;
          started?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "video_meeting_sessions_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "video_meeting_sessions_help_request_id_fkey";
            columns: ["help_request_id"];
            isOneToOne: false;
            referencedRelation: "help_requests";
            referencedColumns: ["id"];
          }
        ];
      };
      workflow_events: {
        Row: {
          actor_login: Pii<"handle", string> | null;
          class_id: number | null;
          conclusion: string | null;
          created_at: string | null;
          event_type: string;
          github_repository_id: number | null;
          head_branch: Pii<"free_text", string> | null;
          head_sha: string | null;
          id: number;
          payload: Pii<"free_text", Json> | null;
          pull_requests: Pii<"free_text", Json> | null;
          repository_id: number | null;
          repository_name: Pii<"handle", string>;
          run_attempt: number | null;
          run_number: number | null;
          run_started_at: string | null;
          run_updated_at: string | null;
          started_at: string | null;
          status: string | null;
          triggering_actor_login: Pii<"handle", string> | null;
          updated_at: string | null;
          workflow_name: string | null;
          workflow_path: string | null;
          workflow_run_id: number;
        };
        Insert: {
          actor_login?: string | null;
          class_id?: number | null;
          conclusion?: string | null;
          created_at?: string | null;
          event_type: string;
          github_repository_id?: number | null;
          head_branch?: string | null;
          head_sha?: string | null;
          id?: number;
          payload?: Json | null;
          pull_requests?: Json | null;
          repository_id?: number | null;
          repository_name: string;
          run_attempt?: number | null;
          run_number?: number | null;
          run_started_at?: string | null;
          run_updated_at?: string | null;
          started_at?: string | null;
          status?: string | null;
          triggering_actor_login?: string | null;
          updated_at?: string | null;
          workflow_name?: string | null;
          workflow_path?: string | null;
          workflow_run_id: number;
        };
        Update: {
          actor_login?: string | null;
          class_id?: number | null;
          conclusion?: string | null;
          created_at?: string | null;
          event_type?: string;
          github_repository_id?: number | null;
          head_branch?: string | null;
          head_sha?: string | null;
          id?: number;
          payload?: Json | null;
          pull_requests?: Json | null;
          repository_id?: number | null;
          repository_name?: string;
          run_attempt?: number | null;
          run_number?: number | null;
          run_started_at?: string | null;
          run_updated_at?: string | null;
          started_at?: string | null;
          status?: string | null;
          triggering_actor_login?: string | null;
          updated_at?: string | null;
          workflow_name?: string | null;
          workflow_path?: string | null;
          workflow_run_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "workflow_events_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_events_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          }
        ];
      };
      workflow_run_error: {
        Row: {
          autograder_regression_test_id: number | null;
          class_id: number;
          created_at: string;
          data: Pii<"free_text", Json> | null;
          id: string;
          is_private: boolean;
          name: Pii<"free_text", string>;
          repository_id: number;
          run_attempt: number | null;
          run_number: number | null;
          submission_id: number | null;
        };
        Insert: {
          autograder_regression_test_id?: number | null;
          class_id: number;
          created_at?: string;
          data?: Json | null;
          id?: string;
          is_private?: boolean;
          name: string;
          repository_id: number;
          run_attempt?: number | null;
          run_number?: number | null;
          submission_id?: number | null;
        };
        Update: {
          autograder_regression_test_id?: number | null;
          class_id?: number;
          created_at?: string;
          data?: Json | null;
          id?: string;
          is_private?: boolean;
          name?: string;
          repository_id?: number;
          run_attempt?: number | null;
          run_number?: number | null;
          submission_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "workflow_run_error_autograder_regression_test_id_fkey";
            columns: ["autograder_regression_test_id"];
            isOneToOne: false;
            referencedRelation: "autograder_regression_test";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_run_error_autograder_regression_test_id_fkey";
            columns: ["autograder_regression_test_id"];
            isOneToOne: false;
            referencedRelation: "autograder_regression_test_by_grader";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_run_error_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_run_error_repository_id_fkey";
            columns: ["repository_id"];
            isOneToOne: false;
            referencedRelation: "repositories";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_run_error_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_run_error_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_run_error_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["activesubmissionid"];
          },
          {
            foreignKeyName: "workflow_run_error_submission_id_fkey";
            columns: ["submission_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["activesubmissionid"];
          }
        ];
      };
      workflow_runs: {
        Row: {
          actor_login: Pii<"handle", string> | null;
          assignment_id: number | null;
          class_id: number;
          completed_at: string | null;
          conclusion: string | null;
          created_at: string;
          head_branch: Pii<"free_text", string> | null;
          head_sha: string | null;
          id: number;
          in_progress_at: string | null;
          profile_id: string | null;
          queue_time_seconds: number | null;
          repository_name: Pii<"handle", string> | null;
          requested_at: string | null;
          run_attempt: number;
          run_number: number | null;
          run_time_seconds: number | null;
          triggering_actor_login: Pii<"handle", string> | null;
          updated_at: string;
          workflow_name: string | null;
          workflow_path: string | null;
          workflow_run_id: number;
        };
        Insert: {
          actor_login?: string | null;
          assignment_id?: number | null;
          class_id: number;
          completed_at?: string | null;
          conclusion?: string | null;
          created_at?: string;
          head_branch?: string | null;
          head_sha?: string | null;
          id?: number;
          in_progress_at?: string | null;
          profile_id?: string | null;
          queue_time_seconds?: number | null;
          repository_name?: string | null;
          requested_at?: string | null;
          run_attempt: number;
          run_number?: number | null;
          run_time_seconds?: number | null;
          triggering_actor_login?: string | null;
          updated_at?: string;
          workflow_name?: string | null;
          workflow_path?: string | null;
          workflow_run_id: number;
        };
        Update: {
          actor_login?: string | null;
          assignment_id?: number | null;
          class_id?: number;
          completed_at?: string | null;
          conclusion?: string | null;
          created_at?: string;
          head_branch?: string | null;
          head_sha?: string | null;
          id?: number;
          in_progress_at?: string | null;
          profile_id?: string | null;
          queue_time_seconds?: number | null;
          repository_name?: string | null;
          requested_at?: string | null;
          run_attempt?: number;
          run_number?: number | null;
          run_time_seconds?: number | null;
          triggering_actor_login?: string | null;
          updated_at?: string;
          workflow_name?: string | null;
          workflow_path?: string | null;
          workflow_run_id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "workflow_runs_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_runs_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_runs_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_runs_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "workflow_runs_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_runs_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workflow_runs_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
    };
    Views: {
      active_submissions_for_class: {
        Row: {
          assignment_id: number | null;
          class_id: number | null;
          groupname: Pii<"free_text", string> | null;
          student_private_profile_id: string | null;
          submission_id: number | null;
        };
        Relationships: [];
      };
      assignment_overview: {
        Row: {
          active_submissions_count: number | null;
          class_id: number | null;
          due_date: string | null;
          id: number | null;
          open_regrade_requests_count: number | null;
          release_date: string | null;
          suggested_due_date: string | null;
          title: string | null;
        };
        Insert: {
          active_submissions_count?: never;
          class_id?: number | null;
          due_date?: string | null;
          id?: number | null;
          open_regrade_requests_count?: never;
          release_date?: string | null;
          suggested_due_date?: string | null;
          title?: string | null;
        };
        Update: {
          active_submissions_count?: never;
          class_id?: number | null;
          due_date?: string | null;
          id?: number | null;
          open_regrade_requests_count?: never;
          release_date?: string | null;
          suggested_due_date?: string | null;
          title?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "assignments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      assignments_with_effective_due_dates: {
        Row: {
          allow_student_formed_groups: boolean | null;
          archived_at: string | null;
          autograder_points: number | null;
          class_id: number | null;
          created_at: string | null;
          description: string | null;
          due_date: string | null;
          gradebook_column_id: number | null;
          grading_rubric_id: number | null;
          group_config: Database["public"]["Enums"]["assignment_group_mode"] | null;
          group_formation_deadline: string | null;
          has_autograder: boolean | null;
          has_handgrader: boolean | null;
          id: number | null;
          latest_template_sha: string | null;
          max_group_size: number | null;
          max_late_tokens: number | null;
          meta_grading_rubric_id: number | null;
          min_group_size: number | null;
          minutes_due_after_lab: number | null;
          release_date: string | null;
          self_review_rubric_id: number | null;
          self_review_setting_id: number | null;
          slug: string | null;
          student_profile_id: string | null;
          student_repo_prefix: string | null;
          suggested_due_date: string | null;
          template_repo: string | null;
          title: string | null;
          total_points: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "assignments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_meta_grading_rubric_id_fkey";
            columns: ["meta_grading_rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_rubric_id_fkey";
            columns: ["grading_rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_self_review_rubric_id_fkey";
            columns: ["self_review_rubric_id"];
            isOneToOne: false;
            referencedRelation: "rubrics";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "assignments_self_review_setting_fkey";
            columns: ["self_review_setting_id"];
            isOneToOne: false;
            referencedRelation: "assignment_self_review_settings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_private_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: true;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_private_profile_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      autograder_regression_test_by_grader: {
        Row: {
          class_id: number | null;
          grader_repo: string | null;
          id: number | null;
          name: string | null;
          repository: Pii<"handle", string> | null;
          score: Pii<"grade", number> | null;
          sha: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "grader_results_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      flashcard_card_analytics: {
        Row: {
          answer_viewed_count: number | null;
          avg_answer_time_ms: number | null;
          avg_got_it_time_ms: number | null;
          avg_keep_trying_time_ms: number | null;
          card_id: number | null;
          class_id: number | null;
          deck_id: number | null;
          got_it_count: number | null;
          keep_trying_count: number | null;
          prompt_views: number | null;
          returned_to_deck: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "flashcard_interaction_logs_card_id_fkey";
            columns: ["card_id"];
            isOneToOne: false;
            referencedRelation: "flashcards";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_deck_id_fkey";
            columns: ["deck_id"];
            isOneToOne: false;
            referencedRelation: "flashcard_deck_analytics";
            referencedColumns: ["deck_id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_deck_id_fkey";
            columns: ["deck_id"];
            isOneToOne: false;
            referencedRelation: "flashcard_decks";
            referencedColumns: ["id"];
          }
        ];
      };
      flashcard_deck_analytics: {
        Row: {
          class_id: number | null;
          deck_id: number | null;
          deck_name: string | null;
          resets: number | null;
          views: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "flashcard_decks_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      flashcard_student_card_analytics: {
        Row: {
          answer_views: number | null;
          avg_answer_time_ms: number | null;
          avg_got_it_time_ms: number | null;
          avg_keep_trying_time_ms: number | null;
          card_id: number | null;
          class_id: number | null;
          deck_id: number | null;
          got_it_count: number | null;
          keep_trying_count: number | null;
          prompt_views: number | null;
          returned_to_deck: number | null;
          student_name: Pii<"name", string> | null;
          student_profile_id: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "flashcard_interaction_logs_card_id_fkey";
            columns: ["card_id"];
            isOneToOne: false;
            referencedRelation: "flashcards";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_deck_id_fkey";
            columns: ["deck_id"];
            isOneToOne: false;
            referencedRelation: "flashcard_deck_analytics";
            referencedColumns: ["deck_id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_deck_id_fkey";
            columns: ["deck_id"];
            isOneToOne: false;
            referencedRelation: "flashcard_decks";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "flashcard_interaction_logs_student_id_fkey";
            columns: ["student_profile_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["user_id"];
          }
        ];
      };
      flashcard_student_deck_analytics: {
        Row: {
          answer_views: number | null;
          class_id: number | null;
          deck_id: number | null;
          mastered_count: number | null;
          name: Pii<"name", string> | null;
          not_mastered_count: number | null;
          prompt_views: number | null;
          returned_to_deck: number | null;
          student_profile_id: string | null;
        };
        Relationships: [];
      };
      pg_buffercache: {
        Row: {
          bufferid: number | null;
          isdirty: boolean | null;
          pinning_backends: number | null;
          relblocknumber: number | null;
          reldatabase: unknown;
          relfilenode: unknown;
          relforknumber: number | null;
          reltablespace: unknown;
          usagecount: number | null;
        };
        Relationships: [];
      };
      review_assignments_summary_by_assignee: {
        Row: {
          assignee_profile_id: string | null;
          assignment_id: number | null;
          assignment_title: string | null;
          class_id: number | null;
          completed_reviews: number | null;
          earliest_release_date: string | null;
          incomplete_reviews: number | null;
          soonest_due_date: string | null;
          total_reviews: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "review_assignments_assignee_profile_id_fkey";
            columns: ["assignee_profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_assignee_profile_id_fkey";
            columns: ["assignee_profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "review_assignments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "review_assignments_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "review_assignments_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
      submissions_agg: {
        Row: {
          assignment_id: number | null;
          avatar_url: Pii<"handle", string> | null;
          created_at: string | null;
          execution_time: number | null;
          groupname: Pii<"free_text", string> | null;
          id: number | null;
          is_review_graded: boolean | null;
          latestsubmissionid: number | null;
          name: Pii<"name", string> | null;
          profile_id: string | null;
          released: string | null;
          repository: Pii<"handle", string> | null;
          ret_code: number | null;
          run_attempt: number | null;
          run_number: number | null;
          score: Pii<"grade", number> | null;
          sha: string | null;
          sortable_name: Pii<"name", string> | null;
          submissioncount: number | null;
          user_id: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "submissio_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissio_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissio_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissio_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "submissio_user_id_fkey1";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submissio_user_id_fkey1";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submissions_profile_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "submissions_profile_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "submissions_profile_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          },
          {
            foreignKeyName: "user_roles_private_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: true;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_private_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: true;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      submissions_with_grades_for_assignment_and_regression_test: {
        Row: {
          activesubmissionid: number | null;
          assignment_id: number | null;
          autograder_score: Pii<"grade", number> | null;
          class_id: number | null;
          class_section_id: number | null;
          class_section_name: string | null;
          created_at: string | null;
          effective_due_date: string | null;
          grader_action_sha: string | null;
          grader_sha: string | null;
          groupname: Pii<"free_text", string> | null;
          id: number | null;
          lab_section_id: number | null;
          lab_section_name: string | null;
          late_due_date: string | null;
          name: Pii<"name", string> | null;
          released: string | null;
          repository: Pii<"handle", string> | null;
          rerun_queued_at: string | null;
          rt_autograder_score: Pii<"grade", number> | null;
          rt_grader_action_sha: string | null;
          rt_grader_sha: string | null;
          sha: string | null;
          sortable_name: Pii<"name", string> | null;
          whatif_autograder_score: Pii<"grade", number> | null;
          whatif_grader_action_sha: string | null;
          whatif_grader_result_id: number | null;
          whatif_grader_sha: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "user_roles_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_class_section_id_fkey";
            columns: ["class_section_id"];
            isOneToOne: false;
            referencedRelation: "class_sections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "user_roles_lab_section_id_fkey";
            columns: ["lab_section_id"];
            isOneToOne: false;
            referencedRelation: "lab_sections";
            referencedColumns: ["id"];
          }
        ];
      };
      submissions_with_grades_for_assignment_nice: {
        Row: {
          activesubmissionid: number | null;
          assignedgradername: Pii<"name", string> | null;
          assignedmetagradername: Pii<"name", string> | null;
          assignment_group_id: number | null;
          assignment_group_mentor_name: Pii<"name", string> | null;
          assignment_id: number | null;
          assignment_slug: string | null;
          autograder_score: Pii<"grade", number> | null;
          checked_at: string | null;
          checked_by: string | null;
          checkername: Pii<"name", string> | null;
          class_id: number | null;
          class_section_id: number | null;
          class_section_name: string | null;
          code_walk_completed: boolean | null;
          code_walk_released: boolean | null;
          code_walk_review_count: number | null;
          completed_at: string | null;
          completed_by: string | null;
          created_at: string | null;
          due_date: string | null;
          grader: string | null;
          grader_action_sha: string | null;
          grader_sha: string | null;
          gradername: Pii<"name", string> | null;
          groupname: Pii<"free_text", string> | null;
          hours: Pii<"grade", number> | null;
          id: number | null;
          individual_scores: Pii<"grade", Json> | null;
          is_placeholder: boolean | null;
          lab_section_id: number | null;
          lab_section_name: string | null;
          late_due_date: string | null;
          meta_grader: string | null;
          name: Pii<"name", string> | null;
          ordinal: number | null;
          per_student_grading_shared_base: Pii<"grade", number> | null;
          per_student_grading_totals: Pii<"grade", Json> | null;
          released: string | null;
          repository: Pii<"handle", string> | null;
          sha: string | null;
          sortable_name: Pii<"name", string> | null;
          student_private_profile_id: string | null;
          tokens_consumed: Pii<"grade", number> | null;
          total_score: Pii<"grade", number> | null;
          tweak: Pii<"grade", number> | null;
        };
        Relationships: [
          {
            foreignKeyName: "submission_reviews_completed_by_fkey";
            columns: ["completed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_completed_by_fkey";
            columns: ["completed_by"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_reviews_grader_fkey";
            columns: ["grader"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_grader_fkey";
            columns: ["grader"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "submission_reviews_meta_grader_fkey";
            columns: ["meta_grader"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "submission_reviews_meta_grader_fkey";
            columns: ["meta_grader"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          }
        ];
      };
      submissions_with_reviews_by_round_for_assignment: {
        Row: {
          assignment_id: number | null;
          assignment_slug: string | null;
          class_id: number | null;
          individual_scores: Pii<"grade", Json> | null;
          per_student_grading_totals: Pii<"grade", Json> | null;
          scores_by_round_private: Pii<"grade", Json> | null;
          scores_by_round_public: Pii<"grade", Json> | null;
          student_private_profile_id: string | null;
        };
        Relationships: [];
      };
      workflow_timing_summary: {
        Row: {
          assignment_id: number | null;
          class_id: number | null;
          completed_at: string | null;
          in_progress_at: string | null;
          profile_id: string | null;
          queue_time_seconds: number | null;
          requested_at: string | null;
          run_attempt: number | null;
          run_time_seconds: number | null;
          workflow_run_id: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "repositories_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignment_overview";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_assignment_id_fkey";
            columns: ["assignment_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_and_regression_test";
            referencedColumns: ["assignment_id"];
          },
          {
            foreignKeyName: "repositories_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "assignments_with_effective_due_dates";
            referencedColumns: ["student_profile_id"];
          },
          {
            foreignKeyName: "repositories_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_agg";
            referencedColumns: ["profile_id"];
          },
          {
            foreignKeyName: "repositories_profile_id_fkey";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "user_roles";
            referencedColumns: ["private_profile_id"];
          },
          {
            foreignKeyName: "repositories_user_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "repositories_user_id_fkey1";
            columns: ["profile_id"];
            isOneToOne: false;
            referencedRelation: "submissions_with_grades_for_assignment_nice";
            referencedColumns: ["student_private_profile_id"];
          },
          {
            foreignKeyName: "workflow_events_class_id_fkey";
            columns: ["class_id"];
            isOneToOne: false;
            referencedRelation: "classes";
            referencedColumns: ["id"];
          }
        ];
      };
    };
    Functions: {
      _activate_seed_submission: {
        Args: { p_seed_job_id: number; p_submission_id: number };
        Returns: undefined;
      };
      _active_early_finalization_at: {
        Args: {
          p_assignment_group_id: number;
          p_assignment_id: number;
          p_excluded_exception_ids?: number[];
          p_profile_id: string;
        };
        Returns: string;
      };
      _auto_assign_reviews_for_assignment: {
        Args: { p_assignment_id: number };
        Returns: Json;
      };
      _backfill_pending_fileless_submissions: {
        Args: { p_limit?: number };
        Returns: number;
      };
      _bound_jsonb_version_map: {
        Args: { p_events: Json; p_limit?: number };
        Returns: Json;
      };
      _calculate_effective_due_date:
        | {
            Args: {
              assignment_id_param: number;
              student_profile_id_param: string;
            };
            Returns: string;
          }
        | {
            Args: {
              assignment_id_param: number;
              base_due_date_param: string;
              base_minutes_due_after_lab_param: number;
              student_profile_id_param: string;
            };
            Returns: string;
          };
      _can_transition_groups: { Args: { p_class_id: number }; Returns: boolean };
      _check_direct_review_assignment_write: {
        Args: {
          p_assignee_profile_id: string;
          p_assignment_id: number;
          p_class_id: number;
          p_rubric_id: number;
          p_submission_id: number;
          p_submission_review_id: number;
          p_target_changed: boolean;
        };
        Returns: undefined;
      };
      _claim_idle_repository_seed_jobs: {
        Args: { p_assignment_id: number; p_repository_ids: number[] };
        Returns: number[];
      };
      _class_review_assignee_profile_ids: {
        Args: { p_class_id: number };
        Returns: string[];
      };
      _cli_resolve_submission_file_id: {
        Args: { p_file_name: string; p_submission_id: number };
        Returns: number;
      };
      _collect_rubric_check_usage: {
        Args: { p_check_ids: number[]; p_class_id: number; p_rubric_id: number };
        Returns: Json;
      };
      _create_missing_repos_after_group_change: {
        Args: { p_assignment_id: number; p_class_id: number };
        Returns: undefined;
      };
      _deadline_regrade_active_state: {
        Args: {
          p_assignment_group_id: number;
          p_assignment_id: number;
          p_profile_id: string;
        };
        Returns: {
          autograder_score: number;
          comment_count: number;
          completed: boolean;
          hand_graded: boolean;
          hand_points: number;
          per_student_totals: Json;
          pushed_at: string;
          released: boolean;
          score: number;
          state_token: string;
          student_tweak_count: number;
          submission_id: number;
        }[];
      };
      _deadline_regrade_enumerate: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_exception_ids: number[];
          p_old_due_date: string;
          p_old_minutes_due_after_lab: number;
        };
        Returns: number;
      };
      _deadline_regrade_group_member: {
        Args: { p_assignment_group_id: number };
        Returns: string;
      };
      _deadline_regrade_preview_busy: {
        Args: {
          p_in_flight: boolean;
          p_started_at: string;
          p_triggered_at: string;
        };
        Returns: boolean;
      };
      _deadline_regrade_settle_lock: {
        Args: { p_assignment_id: number };
        Returns: undefined;
      };
      _deadline_regrade_submission_pushed_at: {
        Args: { p_submission_id: number };
        Returns: string;
      };
      _deadline_regrade_submission_score: {
        Args: { p_submission_id: number };
        Returns: number;
      };
      _deferred_recompute_claim: { Args: { p_key: string }; Returns: boolean };
      _due_date_lookup_allowed: {
        Args: {
          p_assignment_group_id: number;
          p_assignment_id: number;
          p_profile_id: string;
        };
        Returns: boolean;
      };
      _enqueue_daily_repo_analytics_refresh: {
        Args: { p_now: string };
        Returns: number;
      };
      _enqueue_repo_for_new_assignment_group: {
        Args: { p_group_id: number };
        Returns: undefined;
      };
      _enqueue_repository_seed_job: {
        Args: { p_seed_job_id: number };
        Returns: undefined;
      };
      _eval_rubric_report_filter: {
        Args: {
          p_check_ids: number[];
          p_class_section: string;
          p_lab_section: string;
          p_node: Json;
          p_option_keys: string[];
          p_total_score: number;
        };
        Returns: boolean;
      };
      _final_due_date: {
        Args: {
          p_assignment_group_id: number;
          p_assignment_id: number;
          p_base_due_date?: string;
          p_base_minutes_due_after_lab?: number;
          p_cap_at_early_finalization?: boolean;
          p_excluded_exception_ids?: number[];
          p_profile_id: string;
        };
        Returns: string;
      };
      _finish_seed_dispatch: {
        Args: {
          p_error: string;
          p_seed_job_id: number;
          p_status: string;
          p_submission_id?: number;
        };
        Returns: undefined;
      };
      _fork_upstream_problem: {
        Args: { p_template_repo?: string; p_upstream: string };
        Returns: string;
      };
      _grade_targets_for_submission: {
        Args: { p_submission_id: number };
        Returns: string[];
      };
      _grader_result_errors_indicate_failure: {
        Args: { p_errors: Json };
        Returns: boolean;
      };
      _group_assignment_late_tokens_used: {
        Args: {
          p_assignment_group_id: number;
          p_assignment_id: number;
          p_profile_id: string;
        };
        Returns: number;
      };
      _group_repo_transitions_enabled: { Args: never; Returns: boolean };
      _help_request_public_payload: {
        Args: {
          new_row: Database["public"]["Tables"]["help_requests"]["Row"];
          old_row: Database["public"]["Tables"]["help_requests"]["Row"];
          tg_op: string;
        };
        Returns: Json;
      };
      _leave_assignment_group: {
        Args: { p_actor_user_id: string; p_membership_id: number };
        Returns: Json;
      };
      _limit_transition_lock_wait: {
        Args: { p_deadline: string };
        Returns: undefined;
      };
      _lock_assignment_groups_for_review_write: {
        Args: { p_assignment_id: number };
        Returns: undefined;
      };
      _lock_assignment_groups_for_review_write_internal: {
        Args: { p_assignment_id: number };
        Returns: undefined;
      };
      _lock_seed_job_for_dispatch: {
        Args: { p_seed_job_id: number; p_update_repository?: boolean };
        Returns: {
          approved_recipient_profile_ids: string[];
          assignment_id: number;
          attempts: number;
          backup_branch: string | null;
          claimed_run_attempt: number | null;
          claimed_run_id: number | null;
          class_id: number;
          completed_at: string | null;
          created_at: string;
          dispatch_generation: number;
          dispatched_at: string | null;
          effective_handout_sha: string | null;
          error: string | null;
          expected_target_sha: string | null;
          git_provider: string;
          id: number;
          import_mode: string;
          mode: string;
          planned_result_sha: string | null;
          planned_tree_sha: string | null;
          post_seed_handout_sync_pending: boolean;
          pr_closed_numbers: number[];
          pr_closed_without_merge: boolean;
          pr_merge_left_by_sha: Json;
          pr_merge_pushed_at: string | null;
          pr_merge_sha: string | null;
          pr_number: number | null;
          pr_url: string | null;
          push_direct_claim_token: string | null;
          push_direct_claimed_at: string | null;
          reserved_at: string | null;
          result_sha: string | null;
          resulting_submission_id: number | null;
          seed_ordered_at: string | null;
          source_default_branch: string | null;
          source_handout_sha: string | null;
          source_repository_id: number;
          source_sha: string | null;
          source_submission_id: number | null;
          status: string;
          submission_dispatch_error: string | null;
          submission_dispatch_status: string;
          target_branch: string | null;
          target_default_branch: string | null;
          target_group_id: number | null;
          target_profile_id: string | null;
          target_repository_id: number | null;
          transition_id: number;
          trigger_submission: boolean;
          triggered_by_profile_id: string | null;
          triggered_by_user_id: string | null;
          updated_at: string;
          warning: string | null;
          yielded_to_pending_submission_id: number | null;
        };
        SetofOptions: {
          from: "*";
          to: "repository_seed_jobs";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      _lock_seed_job_for_retry: {
        Args: { p_seed_job_id: number };
        Returns: {
          approved_recipient_profile_ids: string[];
          assignment_id: number;
          attempts: number;
          backup_branch: string | null;
          claimed_run_attempt: number | null;
          claimed_run_id: number | null;
          class_id: number;
          completed_at: string | null;
          created_at: string;
          dispatch_generation: number;
          dispatched_at: string | null;
          effective_handout_sha: string | null;
          error: string | null;
          expected_target_sha: string | null;
          git_provider: string;
          id: number;
          import_mode: string;
          mode: string;
          planned_result_sha: string | null;
          planned_tree_sha: string | null;
          post_seed_handout_sync_pending: boolean;
          pr_closed_numbers: number[];
          pr_closed_without_merge: boolean;
          pr_merge_left_by_sha: Json;
          pr_merge_pushed_at: string | null;
          pr_merge_sha: string | null;
          pr_number: number | null;
          pr_url: string | null;
          push_direct_claim_token: string | null;
          push_direct_claimed_at: string | null;
          reserved_at: string | null;
          result_sha: string | null;
          resulting_submission_id: number | null;
          seed_ordered_at: string | null;
          source_default_branch: string | null;
          source_handout_sha: string | null;
          source_repository_id: number;
          source_sha: string | null;
          source_submission_id: number | null;
          status: string;
          submission_dispatch_error: string | null;
          submission_dispatch_status: string;
          target_branch: string | null;
          target_default_branch: string | null;
          target_group_id: number | null;
          target_profile_id: string | null;
          target_repository_id: number | null;
          transition_id: number;
          trigger_submission: boolean;
          triggered_by_profile_id: string | null;
          triggered_by_user_id: string | null;
          updated_at: string;
          warning: string | null;
          yielded_to_pending_submission_id: number | null;
        };
        SetofOptions: {
          from: "*";
          to: "repository_seed_jobs";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      _lock_seed_submitter: {
        Args: {
          p_assignment_id: number;
          p_group_id: number;
          p_profile_id: string;
        };
        Returns: undefined;
      };
      _lock_submission_group_is_archived: {
        Args: { p_submission_id: number };
        Returns: boolean;
      };
      _lock_submission_group_is_archived_internal: {
        Args: { p_submission_id: number };
        Returns: boolean;
      };
      _lock_transition_submitters: {
        Args: {
          p_assignment_id: number;
          p_cancel_reviews: boolean;
          p_deadline: string;
          p_emptied_group_ids: number[];
          p_group_ids: number[];
          p_profile_ids: string[];
          p_student_ids: string[];
        };
        Returns: undefined;
      };
      _materialize_bare_check_regrade_comment: {
        Args: {
          p_author: string;
          p_line: number;
          p_points: number;
          p_regrade_request_id: number;
          p_request: Database["public"]["Tables"]["submission_regrade_requests"]["Row"];
          p_submission_artifact_id: number;
          p_submission_file_id: number;
        };
        Returns: Record<string, unknown>;
      };
      _merge_review_profile_key: {
        Args: {
          p_column: string;
          p_from: string;
          p_map: Json;
          p_submission_review_id: number;
          p_to: string;
        };
        Returns: Json;
      };
      _normalize_group_transitions: {
        Args: { p_transitions: Json };
        Returns: Json;
      };
      _prune_unstamped_push_events: {
        Args: {
          p_events: Json;
          p_keep_sha: string;
          p_remove_key?: string;
          p_upto_version: number;
        };
        Returns: Json;
      };
      _publish_group_transitions_once: {
        Args: {
          p_actor_profile_id: string;
          p_actor_user_id: string;
          p_assignment_id: number;
          p_class_id: number;
          p_deadline: string;
          p_plan: Json;
        };
        Returns: Json;
      };
      _reevaluate_yielded_seed_job_locked: {
        Args: { p_seed_job_id: number };
        Returns: boolean;
      };
      _require_review_assignment_submission_ready: {
        Args: { p_class_id: number; p_submission_id: number };
        Returns: undefined;
      };
      _resolve_course_staff_cc_emails: {
        Args: {
          p_cc_mode: string;
          p_class_id: number;
          p_exclude_user_id: string;
          p_selected_profile_ids: string[];
        };
        Returns: Json;
      };
      _rubric_check_application_stats: {
        Args: { p_assignment_id: number; p_filter: Json; p_rubric_id: number };
        Returns: Json;
      };
      _rubric_report_cohort_member_ids: {
        Args: { p_assignment_id: number; p_filter: Json; p_rubric_id: number };
        Returns: number[];
      };
      _run_grading_automation_cron_assignment: {
        Args: { p_assignment_id: number };
        Returns: string;
      };
      _run_grading_automation_cron_reminders: {
        Args: { p_class_id: number };
        Returns: string;
      };
      _seed_blocking_pending_submission_id: {
        Args: { p_seed_job_id: number; p_submission_id: number };
        Returns: number;
      };
      _seed_dispatch_abandoned: {
        Args: { p_seed_job_id: number };
        Returns: boolean;
      };
      _seed_import_branch: { Args: { p_source_name: string }; Returns: string };
      _seed_job_is_ingesting: {
        Args: { p_seed_job_id: number };
        Returns: boolean;
      };
      _seed_job_ordered_after: {
        Args: { p_job: number; p_other: number };
        Returns: boolean;
      };
      _seed_job_recipients_current: {
        Args: { p_seed_job_id: number };
        Returns: boolean;
      };
      _seed_submission_permanently_superseded: {
        Args: { p_seed_job_id: number; p_submission_id: number };
        Returns: boolean;
      };
      _seed_submission_superseded: {
        Args: { p_seed_job_id: number; p_submission_id: number };
        Returns: boolean;
      };
      _seed_target_chose_since: {
        Args: { p_seed_job_id: number };
        Returns: boolean;
      };
      _seed_target_lock: {
        Args: {
          p_assignment_id: number;
          p_git_provider: string;
          p_group_id: number;
          p_profile_id: string;
        };
        Returns: undefined;
      };
      _seed_target_recipient_ids: {
        Args: {
          p_assignment_id: number;
          p_group_id: number;
          p_profile_id: string;
        };
        Returns: string[];
      };
      _select_grading_automation_cron_assignments: {
        Args: never;
        Returns: number[];
      };
      _select_grading_reminder_cron_classes: { Args: never; Returns: number[] };
      _self_review_readiness_baseline: {
        Args: { p_coding_due: string; p_submission_id: number };
        Returns: string;
      };
      _submission_conflicted_grader_profile_ids: {
        Args: {
          p_assignment_group_id: number;
          p_assignment_id: number;
          p_class_id: number;
          p_profile_id: string;
        };
        Returns: string[];
      };
      _submission_in_archived_group: {
        Args: { p_submission_id: number };
        Returns: boolean;
      };
      _submission_in_archived_group_internal: {
        Args: { p_submission_id: number };
        Returns: boolean;
      };
      _submission_matches_seed_job: {
        Args: { p_seed_job_id: number; p_submission_id: number };
        Returns: boolean;
      };
      _submission_review_is_completable: {
        Args: { p_submission_review_id: number };
        Returns: boolean;
      };
      _submission_review_recompute_scores: {
        Args: { p_submission_review_id: number };
        Returns: undefined;
      };
      _submission_review_unready_reason: {
        Args: { p_submission_id: number };
        Returns: string;
      };
      _sync_assignment_group_repo_permissions: {
        Args: { p_debug_id: string; p_group_id: number };
        Returns: number;
      };
      _sync_group_self_review_due_dates: {
        Args: { p_assignment_group_id: number; p_assignment_id: number };
        Returns: undefined;
      };
      _sync_individual_self_review_due_dates: {
        Args: { p_assignment_id: number; p_profile_id: string };
        Returns: undefined;
      };
      _transition_active_submission_id: {
        Args: {
          p_assignment_id: number;
          p_group_id: number;
          p_profile_id: string;
        };
        Returns: number;
      };
      _transition_check_keys: {
        Args: { p_keys: string[]; p_value: Json; p_what: string };
        Returns: undefined;
      };
      _transition_id: {
        Args: { p_field: string; p_value: Json };
        Returns: number;
      };
      _transition_uuids: {
        Args: { p_field: string; p_value: Json };
        Returns: string[];
      };
      _unassigned_assign_to_student_message: {
        Args: { p_part_names: string[] };
        Returns: string;
      };
      _unassigned_assign_to_student_parts: {
        Args: {
          p_assignments: Json;
          p_part_ids: number[];
          p_rubric_id: number;
          p_submission_id: number;
        };
        Returns: string[];
      };
      _validate_rubric_report_filter: {
        Args: { p_depth: number; p_node: Json };
        Returns: undefined;
      };
      _wake_repository_seed_jobs: {
        Args: { p_repository_id: number };
        Returns: number;
      };
      accept_assignment_group_invitation: {
        Args: { p_invitation_id: number; p_profile_id: string };
        Returns: Json;
      };
      acquire_assignment_due_date_exception_lock: {
        Args: {
          _assignment_group_id: number;
          _assignment_id: number;
          _student_id: string;
        };
        Returns: undefined;
      };
      acquire_repository_git_lease: {
        Args: {
          p_operation: string;
          p_owner_token: string;
          p_repository_id: number;
          p_seed_job_id?: number | null;
          p_ttl_seconds?: number;
        };
        Returns: boolean;
      };
      activate_seed_push_direct_submission: {
        Args: {
          p_claim_token?: string;
          p_expected_promotion_version?: number;
          p_generation: number;
          p_seed_job_id: number;
          p_submission_id: number;
        };
        Returns: Json;
      };
      admin_bind_lti_context: {
        Args: {
          p_class_id?: number;
          p_context_link_id: number;
          p_section_role?: string;
        };
        Returns: {
          ags_lineitems_url: string | null;
          ags_scopes: string[] | null;
          class_id: number | null;
          class_section_id: number | null;
          context_id: string;
          context_label: string | null;
          context_title: string | null;
          created_at: string;
          deployment_id: string;
          grade_sync_enabled: boolean;
          id: number;
          lab_section_id: number | null;
          last_roster_sync_at: string | null;
          last_roster_sync_message: string | null;
          last_roster_sync_status: string | null;
          nrps_url: string | null;
          platform_id: number;
          roster_sync_enabled: boolean;
          section_role: string;
          split_by_member_section: boolean;
          updated_at: string;
        };
        SetofOptions: {
          from: "*";
          to: "lti_context_links";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      admin_bulk_set_user_roles_disabled: {
        Args: {
          p_admin_user_id?: string;
          p_disabled: boolean;
          p_user_role_ids: number[];
        };
        Returns: number;
      };
      admin_create_class: {
        Args: {
          p_course_title?: string;
          p_created_by?: string;
          p_description?: string;
          p_end_date?: string;
          p_github_org_name?: string;
          p_github_template_prefix?: string;
          p_name: string;
          p_start_date?: string;
          p_term: number;
        };
        Returns: number;
      };
      admin_create_class_section: {
        Args: {
          p_campus?: string;
          p_class_id: number;
          p_created_by?: string;
          p_meeting_location?: string;
          p_meeting_times?: string;
          p_name: string;
          p_sis_crn?: number;
        };
        Returns: number;
      };
      admin_create_lab_section: {
        Args: {
          p_campus?: string;
          p_class_id: number;
          p_created_by?: string;
          p_day_of_week?: Database["public"]["Enums"]["day_of_week"];
          p_description?: string;
          p_end_time?: string;
          p_meeting_location?: string;
          p_meeting_times?: string;
          p_name: string;
          p_sis_crn?: number;
          p_start_time?: string;
        };
        Returns: number;
      };
      admin_create_lti_sections_from_canvas: {
        Args: {
          p_context_link_id: number;
          p_created_by?: string;
          p_section_names: string[];
        };
        Returns: {
          canvas_section_name: string;
          created: boolean;
          section_id: number;
          section_type: string;
          sis_crn: number;
        }[];
      };
      admin_delete_class: {
        Args: { p_class_id: number; p_deleted_by?: string };
        Returns: boolean;
      };
      admin_delete_class_section: {
        Args: { p_deleted_by?: string; p_section_id: number };
        Returns: boolean;
      };
      admin_delete_lab_section: {
        Args: { p_deleted_by?: string; p_section_id: number };
        Returns: boolean;
      };
      admin_delete_lti_platform: { Args: { p_id: number }; Returns: undefined };
      admin_enter_course_as_instructor: {
        Args: { p_class_id: number };
        Returns: undefined;
      };
      admin_get_class_sections: {
        Args: { p_class_id: number };
        Returns: {
          campus: string;
          created_at: string;
          meeting_location: string;
          meeting_times: string;
          member_count: number;
          section_id: number;
          section_name: string;
          section_type: string;
          sis_crn: number;
          updated_at: string;
        }[];
      };
      admin_get_classes: {
        Args: never;
        Returns: {
          archived: boolean;
          created_at: string;
          description: string;
          github_org_name: string;
          github_template_prefix: string;
          id: number;
          instructor_count: number;
          name: string;
          student_count: number;
          term: number;
        }[];
      };
      admin_get_disabled_users: {
        Args: { p_class_id?: number };
        Returns: {
          class_id: number;
          class_name: string;
          disabled_at: string;
          profile_name: string;
          role: Database["public"]["Enums"]["app_role"];
          user_email: string;
          user_id: string;
          user_name: string;
          user_role_id: number;
        }[];
      };
      admin_get_github_orgs: {
        Args: never;
        Returns: {
          course_count: number;
          created_at: string;
          default_handout_template_repo: string;
          default_solution_template_repo: string;
          is_configured: boolean;
          org_name: string;
          permission_sync_exempt_users: string[];
          updated_at: string;
        }[];
      };
      admin_get_org_courses: {
        Args: { p_org_name: string };
        Returns: {
          archived: boolean;
          effective_handout_template_repo: string;
          effective_solution_template_repo: string;
          handout_template_repo: string;
          id: number;
          name: string;
          solution_template_repo: string;
          term: number;
        }[];
      };
      admin_get_sis_sync_status: {
        Args: never;
        Returns: {
          class_id: number;
          class_name: string;
          dropped_invitations: number;
          last_sync_message: string;
          last_sync_status: string;
          last_sync_time: string;
          pending_invitations: number;
          sis_sections_count: number;
          sync_enabled: boolean;
          term: number;
          total_invitations: number;
        }[];
      };
      admin_list_lti_contexts: {
        Args: never;
        Returns: {
          class_id: number;
          class_name: string;
          class_section_id: number;
          context_id: string;
          context_label: string;
          context_title: string;
          grade_sync_enabled: boolean;
          id: number;
          lab_section_id: number;
          last_roster_sync_at: string;
          last_roster_sync_status: string;
          platform_id: number;
          platform_name: string;
          roster_sync_enabled: boolean;
          section_role: string;
          split_by_member_section: boolean;
        }[];
      };
      admin_lookup_user_by_email: {
        Args: { p_email: string };
        Returns: {
          name: string;
          user_id: string;
        }[];
      };
      admin_set_section_sync_enabled: {
        Args: {
          p_admin_user_id?: string;
          p_course_id: number;
          p_course_section_id?: number;
          p_enabled: boolean;
          p_lab_section_id?: number;
        };
        Returns: boolean;
      };
      admin_set_sis_sync_enabled: {
        Args: {
          p_admin_user_id?: string;
          p_class_id: number;
          p_enabled: boolean;
        };
        Returns: boolean;
      };
      admin_set_user_role_disabled: {
        Args: {
          p_admin_user_id?: string;
          p_disabled: boolean;
          p_user_role_id: number;
        };
        Returns: boolean;
      };
      admin_trigger_sis_sync: { Args: { p_class_id?: number }; Returns: Json };
      admin_update_class: {
        Args: {
          p_class_id: number;
          p_course_title?: string;
          p_description?: string;
          p_end_date?: string;
          p_github_org_name?: string;
          p_github_template_prefix?: string;
          p_name?: string;
          p_start_date?: string;
          p_term?: number;
          p_updated_by?: string;
        };
        Returns: boolean;
      };
      admin_update_class_section: {
        Args: {
          p_name: string;
          p_section_id: number;
          p_sis_crn?: number;
          p_updated_by?: string;
        };
        Returns: boolean;
      };
      admin_update_lab_section: {
        Args: {
          p_name: string;
          p_section_id: number;
          p_sis_crn?: number;
          p_updated_by?: string;
        };
        Returns: boolean;
      };
      admin_upsert_github_org: {
        Args: {
          p_handout?: string;
          p_org_name: string;
          p_permission_sync_exempt_users?: string[];
          p_solution?: string;
        };
        Returns: undefined;
      };
      admin_upsert_lti_platform: {
        Args: {
          p_auth_login_url: string;
          p_client_id: string;
          p_enabled?: boolean;
          p_id: number;
          p_issuer: string;
          p_jwks_url: string;
          p_name: string;
          p_token_url: string;
        };
        Returns: {
          auth_login_url: string;
          client_id: string;
          created_at: string;
          enabled: boolean;
          id: number;
          issuer: string;
          jwks_url: string;
          name: string;
          token_url: string;
          updated_at: string;
        };
        SetofOptions: {
          from: "*";
          to: "lti_platforms";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      allocate_assignment_group_repo_slug: {
        Args: { p_assignment_id: number; p_group_id: number; p_name: string };
        Returns: string;
      };
      answer_help_request_check_in: {
        Args: { p_fixed: boolean; p_help_request_id: number; p_note?: string };
        Returns: undefined;
      };
      apply_autograder_solution_config: {
        Args: {
          p_advance_sha?: boolean;
          p_assignment_id: number;
          p_autograder_points?: number | null;
          p_config: Json;
          p_expected_config_revision?: number;
          p_expected_latest_autograder_sha?: string;
          p_grader_repo: string;
          p_latest_autograder_sha?: string;
          p_require_expected_sha?: boolean;
          p_require_grader_repo_match?: boolean;
        };
        Returns: Json;
      };
      apply_deadline_regrade: {
        Args: {
          p_acknowledge_hand_grading?: boolean;
          p_candidate_id: number;
          p_expected_current_score: number;
          p_expected_current_state?: string;
          p_expected_current_submission_id: number;
          p_expected_staged_score: number;
          p_expected_staged_submission_id: number;
        };
        Returns: Json;
      };
      apply_late_token_extension: {
        Args: {
          p_assignment_group_id: number;
          p_assignment_id: number;
          p_class_id: number;
          p_creator_id: string;
          p_hours_late: number;
          p_student_id: string;
          p_tokens_needed: number;
        };
        Returns: Json;
      };
      approve_assignment_group_join_request: {
        Args: {
          p_class_id: number;
          p_decision_maker: string;
          p_join_request_id: number;
        };
        Returns: Json;
      };
      assignment_due_date_exception_lock_key: {
        Args: {
          _assignment_group_id: number;
          _assignment_id: number;
          _student_id: string;
        };
        Returns: number;
      };
      assignment_has_repo_source: {
        Args: {
          p_repo_mode: Database["public"]["Enums"]["assignment_repo_mode"];
          p_source_assignment_id: number;
          p_template_repo: string;
        };
        Returns: boolean;
      };
      assignment_repo_setup_jobs_dead_lettered: {
        Args: never;
        Returns: {
          assignment_id: number;
          dead_lettered_at: string;
          kind: Database["public"]["Enums"]["assignment_repo_kind"];
        }[];
      };
      assignment_repo_setup_jobs_in_flight: {
        Args: never;
        Returns: {
          assignment_id: number;
          generation: number;
          kind: Database["public"]["Enums"]["assignment_repo_kind"];
        }[];
      };
      attach_no_repo_submission_files: {
        Args: { p_files: Json; p_submission_id: number };
        Returns: undefined;
      };
      audit_maintain_partitions: { Args: never; Returns: undefined };
      authenticate_testing_center_api_token: {
        Args: { p_request_ip?: string; p_token_hash: string };
        Returns: {
          allow_photo: boolean;
          center_enabled: boolean;
          hid_config: Json;
          ip_allowed: boolean;
          testing_center_id: number;
          token_id: string;
        }[];
      };
      authorize_for_admin: { Args: { p_user_id?: string }; Returns: boolean };
      authorize_for_private_discussion_thread: {
        Args: { p_root: number };
        Returns: boolean;
      };
      authorize_for_submission: {
        Args: { requested_submission_id: number };
        Returns: boolean;
      };
      authorize_for_submission_regrade_comment: {
        Args: { submission_regrade_request_id: number };
        Returns: boolean;
      };
      authorize_for_submission_review: {
        Args: { submission_review_id: number };
        Returns: boolean;
      };
      authorize_for_submission_review_comment_writable: {
        Args: { submission_review_id: number };
        Returns: boolean;
      };
      authorize_for_submission_review_writable: {
        Args: { submission_review_id: number };
        Returns: boolean;
      };
      authorize_for_submission_reviewable: {
        Args: {
          requested_submission_id: number;
          requested_submission_review_id: number;
        };
        Returns: boolean;
      };
      authorize_to_create_own_due_date_extension: {
        Args: {
          _assignment_group_id: number;
          _assignment_id: number;
          _class_id: number;
          _creator_id: string;
          _hours_to_extend: number;
          _student_id: string;
          _tokens_consumed: number;
        };
        Returns: boolean;
      };
      authorizeforanyclassstaff: { Args: never; Returns: boolean };
      authorizeforassignmentgroup: {
        Args: { _assignment_group_id: number };
        Returns: boolean;
      };
      authorizeforclass: { Args: { class__id: number }; Returns: boolean };
      authorizeforclassgrader: { Args: { class__id: number }; Returns: boolean };
      authorizeforclassinstructor: {
        Args: { class__id: number };
        Returns: boolean;
      };
      authorizeforhelprequestparticipant: {
        Args: { p_help_request_id: number };
        Returns: boolean;
      };
      authorizeforhelprequeststaff: {
        Args: { p_class_id: number };
        Returns: boolean;
      };
      authorizeforinstructorofstudent: {
        Args: { _user_id: string };
        Returns: boolean;
      };
      authorizeforinstructororgraderofstudent: {
        Args: { _user_id: string };
        Returns: boolean;
      };
      authorizeforpoll:
        | { Args: { poll__id: number }; Returns: boolean }
        | { Args: { class__id: number; poll__id: number }; Returns: boolean };
      authorizeforprofile: { Args: { profile_id: string }; Returns: boolean };
      authorizeforprofile_in_class: {
        Args: { p_class_id: number; p_profile_id: string };
        Returns: boolean;
      };
      bulk_assign_reviews: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_draft_assignments: Json;
          p_due_date: string;
          p_replace_assignee_profile_id?: string;
          p_rubric_id: number;
          p_skip_covered_slots?: boolean;
        };
        Returns: Json;
      };
      bulk_csv_import_enrollment: {
        Args: {
          p_class_id: number;
          p_enrollment_data: Json;
          p_import_mode: string;
          p_notify?: boolean;
        };
        Returns: Json;
      };
      bulk_update_review_assignment_due_dates: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_due_date: string;
          p_only_incomplete?: boolean;
          p_rubric_id: number;
        };
        Returns: Json;
      };
      calculate_effective_due_date: {
        Args: { assignment_id_param: number; student_profile_id_param: string };
        Returns: string;
      };
      calculate_final_due_date: {
        Args: {
          assignment_group_id_param?: number;
          assignment_id_param: number;
          student_profile_id_param: string;
        };
        Returns: string;
      };
      calculate_queue_metrics_at_start: {
        Args: { p_help_request_id: number; p_queue_id: number };
        Returns: {
          longest_wait_seconds: number;
          queue_depth: number;
        }[];
      };
      calculate_uncapped_final_due_date: {
        Args: {
          assignment_group_id_param?: number;
          assignment_id_param: number;
          student_profile_id_param: string;
        };
        Returns: string;
      };
      call_cache_invalidate: { Args: { tags: string[] }; Returns: undefined };
      call_edge_function_internal: {
        Args: {
          headers?: Json;
          method: string;
          new_record?: Json;
          old_record?: Json;
          op?: string;
          params?: Json;
          schema_name?: string;
          table_name?: string;
          timeout_ms?: number;
          url_path: string;
        };
        Returns: undefined;
      };
      call_edge_function_internal_post_payload: {
        Args: {
          headers?: Json;
          payload?: Json;
          timeout_ms?: number;
          url_path: string;
        };
        Returns: undefined;
      };
      can_access_help_request: {
        Args: { help_request_id: number };
        Returns: boolean;
      };
      can_access_poll_response: {
        Args: { poll_id: string; profile_id: string };
        Returns: boolean;
      };
      can_access_submission_storage_path: {
        Args: { path: string };
        Returns: boolean;
      };
      can_add_profile_to_help_request: {
        Args: { p_help_request_id: number; p_profile_id: string };
        Returns: boolean;
      };
      can_follow_up_help_request: {
        Args: { p_class_id: number; p_followup_to: number };
        Returns: boolean;
      };
      can_manage_survey_in_class: {
        Args: { p_class_id: number; p_survey_id: string };
        Returns: boolean;
      };
      can_respond_to_survey: {
        Args: { p_profile_id: string; p_survey_id: string };
        Returns: boolean;
      };
      cancel_deadline_regrade_preview: {
        Args: { p_candidate_id: number; p_generation: number };
        Returns: Json;
      };
      cbtf_hid_config_is_valid: { Args: { cfg: Json }; Returns: boolean };
      cbtf_json_is_int_between: {
        Args: { hi: number; lo: number; v: Json };
        Returns: boolean;
      };
      cbtf_locations_config_is_valid: { Args: { cfg: Json }; Returns: boolean };
      channel_has_subscribers: { Args: { p_channel: string }; Returns: boolean };
      check_assignment_deadlines_passed: { Args: never; Returns: undefined };
      check_assignment_release_dates: { Args: never; Returns: undefined };
      check_can_remove_from_help_request: {
        Args: {
          p_class_id: number;
          p_help_request_id: number;
          p_profile_id_to_remove: string;
          p_user_id: string;
        };
        Returns: boolean;
      };
      check_discord_error_threshold: {
        Args: { p_guild_id: string; p_window_minutes?: number };
        Returns: number;
      };
      check_discord_role_sync_after_link: {
        Args: { p_user_id: string };
        Returns: undefined;
      };
      check_github_error_threshold: {
        Args: { p_org: string; p_threshold: number; p_window_minutes: number };
        Returns: number;
      };
      check_gradebook_realtime_authorization: {
        Args: { topic_text: string };
        Returns: boolean;
      };
      check_grading_completion_eligibility: {
        Args: { p_assignment_id: number };
        Returns: {
          completable: number;
          missing_required_checks: number;
          total_incomplete: number;
        }[];
      };
      check_no_submission_release_dates: { Args: never; Returns: undefined };
      check_required_check_satisfied_for_uncovered: {
        Args: {
          p_is_individual: boolean;
          p_num_targets: number;
          p_rubric_check_id: number;
          p_submission_review_id: number;
          p_targets: string[];
        };
        Returns: boolean;
      };
      check_self_review_filter_for_submissions: {
        Args: {
          p_allowed_statuses: string[];
          p_assignment_id: number;
          p_submission_ids: number[];
        };
        Returns: Json;
      };
      check_unified_realtime_authorization: {
        Args: { topic_text: string };
        Returns: boolean;
      };
      claim_assignment_repo_setup: {
        Args: {
          p_assignment_id: number;
          p_claim_token?: string;
          p_expected_generation?: number;
          p_holder: string;
          p_kind: Database["public"]["Enums"]["assignment_repo_kind"];
          p_skip_if_completed?: boolean;
          p_ttl_seconds?: number;
        };
        Returns: string;
      };
      claim_discord_guild: {
        Args: { p_claimed_by?: string; p_class_id: number; p_guild_id: string };
        Returns: {
          claimed_at: string;
          claimed_by: string;
          class_id: number;
          guild_id: string;
          previous_guild_id: string;
        }[];
      };
      claim_discord_invite: {
        Args: {
          p_class_id: number;
          p_expires_at: string;
          p_guild_id: string;
          p_invite_code: string;
          p_invite_url: string;
          p_user_id: string;
        };
        Returns: {
          claimed: boolean;
          winning_invite_url: string;
        }[];
      };
      claim_forgejo_group_repo_revocation: {
        Args: { p_id: number; p_stale_minutes: number };
        Returns: number;
      };
      claim_forgejo_repo_archive: {
        Args: {
          p_id: number;
          p_require_no_destination?: boolean;
          p_stale_minutes: number;
        };
        Returns: string;
      };
      claim_forgejo_repo_token_revocation: {
        Args: { p_id: number; p_stale_minutes: number };
        Returns: number;
      };
      claim_git_account: {
        Args: {
          p_instance_url: string;
          p_stale_minutes: number;
          p_user_id: string;
        };
        Returns: boolean;
      };
      claim_seed_merge_push: {
        Args: { p_job_id: number; p_merge_sha: string; p_pushed_at?: string };
        Returns: undefined;
      };
      claim_submission_ingestion_lease: {
        Args: {
          p_lease_token: string;
          p_stale_after_seconds?: number;
          p_submission_id: number;
        };
        Returns: string;
      };
      class_team_member_usernames: {
        Args: { p_class_id: number; p_kind: string };
        Returns: string[];
      };
      cleanup_discord_async_errors: { Args: never; Returns: undefined };
      cleanup_expired_realtime_subscriptions: {
        Args: never;
        Returns: undefined;
      };
      cleanup_failed_seed_push_direct_submission: {
        Args: {
          p_claim_token: string;
          p_error?: string;
          p_generation: number;
          p_seed_job_id: number;
          p_submission_id: number;
        };
        Returns: Json;
      };
      cleanup_github_async_errors: { Args: never; Returns: undefined };
      cleanup_individual_repositories_for_assignment: {
        Args: { p_assignment_id: number; p_class_id: number };
        Returns: Json;
      };
      cleanup_unprovisioned_repositories: {
        Args: { p_assignment_id: number };
        Returns: number;
      };
      clear_all_incomplete_review_assignments: {
        Args: { p_assignment_id: number; p_class_id: number };
        Returns: Json;
      };
      clear_auto_assign_review_tombstones: {
        Args: { p_assignment_id: number };
        Returns: number;
      };
      clear_discord_tracking_for_class: {
        Args: { p_class_id: number };
        Returns: undefined;
      };
      clear_incomplete_assignments_for_user: {
        Args: {
          p_assignee_profile_id: string;
          p_assignment_id: number;
          p_class_id: number;
          p_rubric_id?: number;
          p_rubric_part_ids?: number[];
        };
        Returns: Json;
      };
      clear_org_membership_and_repair: {
        Args: { p_org: string; p_self_departed?: boolean; p_user_id: string };
        Returns: number;
      };
      clear_org_self_departure_and_repair: {
        Args: { p_max_left_at?: string; p_org: string; p_user_id: string };
        Returns: number;
      };
      clear_stale_ingestion_pending: {
        Args: { p_limit?: number; p_lookback_hours?: number };
        Returns: number;
      };
      clear_unfinished_review_assignments: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_class_section_ids?: number[];
          p_lab_section_ids?: number[];
          p_rubric_id: number;
          p_rubric_part_ids?: number[];
          p_student_tag_filters?: Json;
        };
        Returns: Json;
      };
      cli_bulk_update_gradebook_cells: {
        Args: {
          p_class_id: number;
          p_dry_run?: boolean;
          p_include_current?: boolean;
          p_only_if_missing?: boolean;
          p_request_id?: string;
          p_updates: Json;
        };
        Returns: Json;
      };
      cli_gradebook_column_stats: {
        Args: {
          p_class_id: number;
          p_column_ids?: number[];
          p_gradebook_id: number;
        };
        Returns: Json;
      };
      cli_gradebook_recalc_status: {
        Args: {
          p_class_id: number;
          p_gradebook_id: number;
          p_student_ids?: string[];
        };
        Returns: Json;
      };
      cli_gradebook_schema_apply: {
        Args: {
          p_class_id: number;
          p_dry_run?: boolean;
          p_expected_fingerprint: string;
          p_plan: Json;
        };
        Returns: Json;
      };
      cli_gradebook_schema_fingerprint: {
        Args: { p_class_id: number; p_gradebook_id: number };
        Returns: string;
      };
      cli_gradebook_schema_fingerprint_internal: {
        Args: { p_gradebook_id: number };
        Returns: string;
      };
      cli_gradebook_schema_resolve_dependencies: {
        Args: { p_deps: Json; p_ids: Json };
        Returns: Json;
      };
      cli_import_submission_comments_batch: {
        Args: {
          p_artifact_comments: Json;
          p_assignment_id: number;
          p_authors_by_submission: Json;
          p_class_id: number;
          p_default_author: string;
          p_dry_run: boolean;
          p_file_comments: Json;
          p_mode: string;
          p_run_sync_only?: boolean;
          p_skip_sync?: boolean;
          p_submission_comments: Json;
          p_sync_submission_ids: number[];
        };
        Returns: Json;
      };
      cli_import_submission_comments_batch_unreleased: {
        Args: {
          p_artifact_comments: Json;
          p_assignment_id: number;
          p_authors_by_submission: Json;
          p_class_id: number;
          p_default_author: string;
          p_dry_run: boolean;
          p_file_comments: Json;
          p_mode: string;
          p_run_sync_only?: boolean;
          p_skip_sync?: boolean;
          p_submission_comments: Json;
          p_sync_submission_ids: number[];
        };
        Returns: Json;
      };
      cloud_workspaces_enabled: { Args: { p_features: Json }; Returns: boolean };
      coder_workspace_deletion_date: {
        Args: { p_workspace_id: number };
        Returns: string;
      };
      commit_assignment_handout_repo: {
        Args: {
          p_assignment_id: number;
          p_claim_token?: string;
          p_class_id: number;
          p_expected_assignment_slug: string;
          p_expected_class_slug: string;
          p_expected_generation?: number;
          p_expected_org: string;
          p_expected_repo_mode: string;
          p_expected_submission_mode?: string;
          p_latest_template_sha?: string;
          p_repository: string;
          p_upstream_repo?: string;
        };
        Returns: Json;
      };
      commit_assignment_solution_repo: {
        Args: {
          p_allow_replace_repo?: string;
          p_assignment_id: number;
          p_autograder_points: number | null;
          p_claim_token?: string;
          p_class_id: number;
          p_config: Json | null;
          p_expected_assignment_slug?: string;
          p_expected_class_slug?: string;
          p_expected_generation?: number;
          p_expected_org?: string;
          p_expected_repo_mode?: string;
          p_grader_repo: string;
          p_latest_autograder_sha?: string;
        };
        Returns: Json;
      };
      complete_eligible_grading_reviews: {
        Args: { p_assignment_id: number };
        Returns: number;
      };
      complete_seed_submission_ingestion_lease: {
        Args: {
          p_generation: number;
          p_lease_token: string;
          p_run_attempt: number;
          p_run_id: number;
          p_seed_job_id: number;
          p_submission_id: number;
        };
        Returns: Json;
      };
      complete_submission_ingestion_lease: {
        Args: {
          p_activate_if_latest?: boolean;
          p_lease_token: string;
          p_submission_id: number;
        };
        Returns: boolean;
      };
      consume_proctor_rate_limit: {
        Args: {
          p_actor_user_id: string;
          p_endpoint: string;
          p_limit: number;
          p_window_seconds?: number;
        };
        Returns: boolean;
      };
      convert_gradebook_column_missing_to_zero: {
        Args: { p_column_id: number };
        Returns: number;
      };
      copy_groups_from_assignment: {
        Args: {
          p_class_id: number;
          p_source_assignment_id: number;
          p_target_assignment_id: number;
        };
        Returns: Json;
      };
      create_all_manual_submissions_for_assignment: {
        Args: { p_assignment_id: number; p_class_id: number };
        Returns: undefined;
      };
      create_all_repos_for_assignment:
        | {
            Args: {
              assignment_id: number;
              course_id: number;
              p_force?: boolean;
            };
            Returns: undefined;
          }
        | {
            Args: {
              assignment_id: number;
              course_id: number;
              p_force?: boolean;
            };
            Returns: undefined;
          };
      create_all_repos_for_assignment_internal: {
        Args: { assignment_id: number; course_id: number; p_force?: boolean };
        Returns: undefined;
      };
      create_help_request_message_notification: {
        Args: {
          p_author_name: string;
          p_author_profile_id: string;
          p_class_id: number;
          p_help_queue_id: number;
          p_help_queue_name: string;
          p_help_request_creator_name: string;
          p_help_request_creator_profile_id: string;
          p_help_request_id: number;
          p_is_private?: boolean;
          p_message_id: number;
          p_message_preview: string;
        };
        Returns: undefined;
      };
      create_help_request_notification: {
        Args: {
          p_action?: string;
          p_assignee_name?: string;
          p_assignee_profile_id?: string;
          p_class_id: number;
          p_creator_name: string;
          p_creator_profile_id: string;
          p_help_queue_id: number;
          p_help_queue_name: string;
          p_help_request_id: number;
          p_is_private?: boolean;
          p_notification_type: string;
          p_request_preview?: string;
          p_status?: Database["public"]["Enums"]["help_request_status"];
        };
        Returns: undefined;
      };
      create_help_request_with_participants: {
        Args: {
          p_file_references?: Json;
          p_followup_to?: number;
          p_help_queue_id: number;
          p_is_private?: boolean;
          p_location_type?: Database["public"]["Enums"]["location_type"];
          p_referenced_submission_id?: number;
          p_request: string;
          p_student_profile_ids?: string[];
          p_template_id?: number;
        };
        Returns: number;
      };
      create_invitation: {
        Args: {
          p_class_id: number;
          p_class_section_id?: number;
          p_email?: string;
          p_invited_by?: string;
          p_lab_section_id?: number;
          p_name?: string;
          p_role: Database["public"]["Enums"]["app_role"];
          p_sis_managed?: boolean;
          p_sis_user_id: number;
        };
        Returns: number;
      };
      create_manual_submission: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id: number;
          p_profile_id?: string;
        };
        Returns: number;
      };
      create_manual_submission_internal: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id: number;
          p_profile_id?: string;
        };
        Returns: number;
      };
      create_manual_submissions_for_non_submitters: {
        Args: {
          p_assignment_group_ids?: number[];
          p_assignment_id: number;
          p_profile_ids?: string[];
        };
        Returns: number[];
      };
      create_no_repo_submission: {
        Args: { p_assignment_id: number; p_files: Json };
        Returns: number;
      };
      create_no_repo_submission_internal: {
        Args: {
          p_assignment_group_id: number;
          p_assignment_id: number;
          p_profile_id: string;
        };
        Returns: number;
      };
      create_push_direct_submission_row: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id: number;
          p_bypass_early_finalization?: boolean;
          p_class_id: number;
          p_expected_promotion_version?: number;
          p_is_not_graded?: boolean;
          p_profile_id?: string;
          p_push_event_id?: string;
          p_repository: string;
          p_repository_id: number;
          p_seed_claim_token?: string;
          p_seed_generation?: number;
          p_seed_job_id?: number;
          p_sha: string;
          p_staff_triggered?: boolean;
        };
        Returns: number;
      };
      create_regrade_request: {
        Args: {
          private_profile_id: string;
          submission_artifact_comment_id?: number;
          submission_comment_id?: number;
          submission_file_comment_id?: number;
        };
        Returns: number;
      };
      create_regrade_request_for_check: {
        Args: {
          p_rubric_check_id: number;
          p_submission_review_id: number;
          private_profile_id: string;
        };
        Returns: number;
      };
      create_repos_for_student: {
        Args: { class_id?: number; p_force?: boolean; user_id: string };
        Returns: undefined;
      };
      create_submission_for_student: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id: number;
          p_profile_id?: string;
        };
        Returns: number;
      };
      create_submission_with_ingestion_lease: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id: number;
          p_class_id: number;
          p_is_not_graded?: boolean;
          p_is_staged?: boolean;
          p_lease_token: string;
          p_profile_id?: string;
          p_repository: string;
          p_repository_check_run_id?: number;
          p_repository_id: number;
          p_run_attempt: number;
          p_run_number: number;
          p_seed_job_id?: number;
          p_sha: string;
          p_staff_triggered?: boolean;
          p_staged_generation?: number;
        };
        Returns: number;
      };
      create_survey_assignments: {
        Args: { p_profile_ids: string[]; p_survey_id: string };
        Returns: undefined;
      };
      create_system_notification: {
        Args: {
          p_backdrop_dismiss?: boolean;
          p_campaign_id?: string;
          p_created_by?: string;
          p_display?: string;
          p_expires_at?: string;
          p_icon?: string;
          p_max_width?: string;
          p_message: string;
          p_persistent?: boolean;
          p_position?: string;
          p_severity?: string;
          p_target_course_ids?: number[];
          p_target_roles?: Database["public"]["Enums"]["app_role"][];
          p_target_user_ids?: string[];
          p_title: string;
          p_track_engagement?: boolean;
        };
        Returns: number;
      };
      create_testing_center_api_token: {
        Args: {
          p_allow_photo?: boolean;
          p_allowed_cidrs?: unknown[];
          p_label: string;
          p_testing_center_id: number;
        };
        Returns: Json;
      };
      create_user_role_for_existing_user: {
        Args: {
          p_class_id: number;
          p_name: string;
          p_role: Database["public"]["Enums"]["app_role"];
          p_sis_id?: number;
          p_user_id: string;
        };
        Returns: number;
      };
      criteria_max_satisfied_for_uncovered: {
        Args: {
          p_is_individual: boolean;
          p_max: number;
          p_num_targets: number;
          p_rubric_criteria_id: number;
          p_submission_review_id: number;
          p_targets: string[];
        };
        Returns: boolean;
      };
      criteria_min_satisfied_for_uncovered: {
        Args: {
          p_is_individual: boolean;
          p_min: number;
          p_num_targets: number;
          p_rubric_criteria_id: number;
          p_submission_review_id: number;
          p_targets: string[];
        };
        Returns: boolean;
      };
      custom_access_token_hook: { Args: { event: Json }; Returns: Json };
      deactivate_expired_polls: { Args: never; Returns: undefined };
      deadline_regrade_comparisons: {
        Args: { p_batch_id: number };
        Returns: {
          candidate_id: number;
          current_autograder_score: number | null;
          current_comment_count: number | null;
          current_completed: boolean | null;
          current_hand_points: number | null;
          current_pushed_at: string | null;
          current_released: boolean | null;
          current_score: number | null;
          current_state: string | null;
          current_student_tweak_count: number | null;
          current_submission_id: number | null;
          needs_acknowledgement: boolean;
          newer_than_candidate: boolean;
          staged_score: number | null;
          staged_submission_id: number | null;
        }[];
      };
      delete_assignment_with_all_data: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_enqueue_github_archives?: boolean;
          p_expected_repository_ids?: number[];
        };
        Returns: Json;
      };
      delete_queued_messages_for_class: {
        Args: { p_class_id: number };
        Returns: {
          deleted_count: number;
          deleted_message_ids: number[];
        }[];
      };
      delete_queued_messages_for_class_simple: {
        Args: { p_class_id: number };
        Returns: number;
      };
      delete_rejected_submission_with_lease: {
        Args: { p_lease_token: string; p_submission_id: number };
        Returns: boolean;
      };
      delete_repository_rows: {
        Args: { p_repository_ids: number[] };
        Returns: number;
      };
      delete_submission_files_with_lease: {
        Args: {
          p_clear_workflow_run_errors?: boolean;
          p_lease_token: string;
          p_submission_id: number;
        };
        Returns: boolean;
      };
      delete_system_notifications_by_campaign: {
        Args: { p_campaign_id: string; p_deleted_by?: string };
        Returns: number;
      };
      disconnect_discord_guild: {
        Args: { p_actor?: string; p_class_id: number };
        Returns: {
          class_id: number;
          previous_guild_id: string;
        }[];
      };
      discord_student_join_enabled: {
        Args: { p_class_id: number };
        Returns: boolean;
      };
      discussion_private_post_readers: {
        Args: { p_thread_id: number };
        Returns: string[];
      };
      discussion_reply_can_answer: {
        Args: { p_question: number; p_reply: number };
        Returns: boolean;
      };
      discussion_threads_readable_by: {
        Args: { p_thread_ids: number[]; p_user_id: string };
        Returns: number[];
      };
      dismiss_deadline_regrade_batch: {
        Args: { p_batch_id: number; p_status?: string };
        Returns: undefined;
      };
      dissolve_or_archive_empty_assignment_group: {
        Args: {
          p_actor_user_id?: string;
          p_former_member_ids?: string[];
          p_group_id: number;
          p_reason: string;
        };
        Returns: string;
      };
      dual_active_invariants_version: { Args: never; Returns: number };
      enqueue_assignment_repo_setup: {
        Args: {
          p_assignment_id: number;
          p_bump_generation?: boolean;
          p_debug_id?: string;
          p_kind: Database["public"]["Enums"]["assignment_repo_kind"];
          p_reconcile_mode?: string;
        };
        Returns: number;
      };
      enqueue_autograder_reruns: {
        Args: {
          p_auto_promote?: boolean;
          p_class_id: number;
          p_grader_sha?: string;
          p_submission_ids: number[];
        };
        Returns: Json;
      };
      enqueue_create_repo_for_repository: {
        Args: { p_repository_id: number };
        Returns: number;
      };
      enqueue_discord_batch_role_sync: { Args: never; Returns: undefined };
      enqueue_discord_channel_creation: {
        Args: {
          p_channel_name?: string;
          p_channel_type: Database["public"]["Enums"]["discord_channel_type"];
          p_class_id: number;
          p_guild_id?: string;
          p_resource_id?: number;
        };
        Returns: undefined;
      };
      enqueue_discord_discussion_thread_message: {
        Args: { p_action?: string; p_thread_id: number };
        Returns: undefined;
      };
      enqueue_discord_help_request_message: {
        Args: { p_action?: string; p_help_request_id: number };
        Returns: undefined;
      };
      enqueue_discord_invites_for_existing_users: {
        Args: { p_class_id: number; p_guild_id: string };
        Returns: undefined;
      };
      enqueue_discord_queue_assignment_message: {
        Args: { p_action?: string; p_queue_assignment_id: number };
        Returns: undefined;
      };
      enqueue_discord_register_commands: { Args: never; Returns: undefined };
      enqueue_discord_regrade_request_message: {
        Args: { p_action?: string; p_regrade_request_id: number };
        Returns: undefined;
      };
      enqueue_discord_role_creation: {
        Args: { p_class_id: number; p_guild_id?: string; p_role_type: string };
        Returns: undefined;
      };
      enqueue_discord_role_sync: {
        Args: {
          p_action?: string;
          p_class_id: number;
          p_membership_verified_at?: string;
          p_role: Database["public"]["Enums"]["app_role"];
          p_user_id: string;
        };
        Returns: undefined;
      };
      enqueue_discord_roles_creation: {
        Args: { p_class_id: number; p_guild_id?: string };
        Returns: undefined;
      };
      enqueue_due_closed_gradebook_columns: { Args: never; Returns: number };
      enqueue_exam_finalize: { Args: { p_batch_id: number }; Returns: number };
      enqueue_exam_process_batch: {
        Args: { p_batch_id: number };
        Returns: number;
      };
      enqueue_exam_template_extraction: {
        Args: { p_exam_id: number; p_expected_template_page_ids?: number[] };
        Returns: number;
      };
      enqueue_github_archive_repo: {
        Args: {
          p_class_id: number;
          p_debug_id?: string;
          p_git_provider?: string;
          p_org: string;
          p_repo: string;
        };
        Returns: number;
      };
      enqueue_github_create_repo: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id?: number;
          p_branch_protection?: Json;
          p_class_id: number;
          p_course_slug: string;
          p_creation_method?: string;
          p_debug_id?: string;
          p_github_usernames: string[];
          p_is_template_repo?: boolean;
          p_latest_template_sha?: string;
          p_org: string;
          p_profile_id?: string;
          p_repo_name: string;
          p_source_repo?: string;
          p_student_team_permission?: string;
          p_template_repo: string;
        };
        Returns: number;
      };
      enqueue_github_org_reinvite: {
        Args: {
          p_class_id: number;
          p_course_slug: string;
          p_debug_id?: string;
          p_is_staff: boolean;
          p_org: string;
          p_user_id: string;
        };
        Returns: number;
      };
      enqueue_github_sync_repo_permissions: {
        Args: {
          p_class_id: number;
          p_course_slug: string;
          p_debug_id?: string;
          p_github_usernames: string[];
          p_org: string;
          p_repo: string;
        };
        Returns: number;
      };
      enqueue_github_sync_staff_team: {
        Args: {
          p_affected_user_id?: string;
          p_class_id: number;
          p_course_slug: string;
          p_debug_id?: string;
          p_org: string;
        };
        Returns: number;
      };
      enqueue_github_sync_student_team: {
        Args: {
          p_affected_user_id?: string;
          p_class_id: number;
          p_course_slug: string;
          p_debug_id?: string;
          p_org: string;
        };
        Returns: number;
      };
      enqueue_gradebook_row_recalculation: {
        Args: {
          p_class_id: number;
          p_gradebook_id: number;
          p_is_private: boolean;
          p_reason?: string;
          p_student_id: string;
          p_trigger_id?: number;
        };
        Returns: undefined;
      };
      enqueue_gradebook_row_recalculation_batch: {
        Args: { p_rows: Json[] };
        Returns: undefined;
      };
      enqueue_post_seed_handout_sync: {
        Args: { p_repository_id: number };
        Returns: boolean;
      };
      enqueue_repo_analytics_fetch: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_org: string;
          p_repository_id?: number;
        };
        Returns: number;
      };
      enqueue_sync_repo_permissions_for_repo: {
        Args: { p_repo_id: number };
        Returns: undefined;
      };
      enumerate_deadline_regrade_candidates: {
        Args: {
          p_assignment_id: number;
          p_old_due_date: string;
          p_old_minutes_due_after_lab: number;
        };
        Returns: number;
      };
      enumerate_exception_regrade_candidates: {
        Args: { p_exception_ids: number[] };
        Returns: number;
      };
      escalate_help_request: {
        Args: { p_help_request_id: number; p_note: string };
        Returns: undefined;
      };
      evaluate_error_pin_rule: {
        Args: {
          p_grader_result_id: number;
          p_match_type: string;
          p_match_value: string;
          p_match_value_max: string;
          p_submission_id: number;
          p_target: Database["public"]["Enums"]["error_pin_rule_target"];
          p_test_id?: number;
          p_test_name_filter: string;
        };
        Returns: boolean;
      };
      exam_create: {
        Args: {
          p_assignment_id: number;
          p_delivery_mode?: string;
          p_num_pages?: number;
          p_source_type?: string;
          p_template_markdown?: string;
          p_template_pdf_path?: string;
        };
        Returns: number;
      };
      exam_create_submission: {
        Args: {
          p_expected_profile_id?: string;
          p_scanned_submission_id: number;
        };
        Returns: number;
      };
      exam_link_scan_groups: {
        Args: { p_batch_id: number; p_groups: Json };
        Returns: Json;
      };
      exam_reclaim_stale_extraction_jobs: {
        Args: { p_exam_id: number };
        Returns: number;
      };
      exam_sync_rubric_from_questions: {
        Args: { p_exam_id: number; p_rubric_id: number };
        Returns: undefined;
      };
      exam_upsert_questions_and_regions: {
        Args: { p_exam_id: number; p_questions: Json; p_regions: Json };
        Returns: undefined;
      };
      exam_worker_give_up: {
        Args: {
          p_batch_id?: number;
          p_class_id?: number;
          p_debug_id?: string;
          p_envelope: Json;
          p_error_message: string;
          p_error_type: string;
          p_method: string;
          p_msg_id: number;
          p_read_ct: number;
          p_retry_count: number;
        };
        Returns: string;
      };
      exam_worker_link_scan_groups: {
        Args: {
          p_batch_id: number;
          p_groups: Json;
          p_msg_id: number;
          p_read_ct: number;
        };
        Returns: Json;
      };
      exam_worker_set_batch_status: {
        Args: {
          p_batch_id: number;
          p_from: string[];
          p_msg_id: number;
          p_read_ct: number;
          p_status: string;
        };
        Returns: string;
      };
      exam_worker_set_match_suggestion: {
        Args: {
          p_detected_name?: string;
          p_detected_sis_id?: string;
          p_match_confidence: number;
          p_match_status: string;
          p_matched_profile_id?: string;
          p_msg_id: number;
          p_read_ct: number;
          p_scanned_id: number;
        };
        Returns: string;
      };
      exams_feature_enabled: { Args: { p_class_id: number }; Returns: boolean };
      finalize_submission_early: {
        Args: { this_assignment_id: number; this_profile_id: string };
        Returns: Json;
      };
      finish_forgejo_group_repo_revocation: {
        Args: {
          p_assignment_group_id: number;
          p_claim_id: number;
          p_id: number;
          p_profile_id: string;
        };
        Returns: undefined;
      };
      finish_forgejo_repo_token_revocation: {
        Args: { p_claim_id: number; p_id: number };
        Returns: undefined;
      };
      finish_help_request: {
        Args: { p_end_ticket?: boolean; p_help_request_id: number };
        Returns: undefined;
      };
      fix_assignment_repo_permissions: {
        Args: { p_assignment_id: number; p_class_id: number };
        Returns: Json;
      };
      forgejo_accounts_needed: {
        Args: {
          p_instance_url: string;
          p_limit: number;
          p_stale_minutes: number;
        };
        Returns: {
          email: string;
          name: string;
          user_id: string;
        }[];
      };
      forgejo_group_member_logins: {
        Args: { p_assignment_group_id: number; p_instance_url: string };
        Returns: {
          login: string;
        }[];
      };
      forgejo_group_members_left: {
        Args: { p_group_ids: number[]; p_profile_ids: string[] };
        Returns: undefined;
      };
      forgejo_group_members_rejoined: {
        Args: { p_group_ids: number[]; p_profile_ids: string[] };
        Returns: undefined;
      };
      forgejo_group_repo_revocations_needed: {
        Args: {
          p_instance_url: string;
          p_limit: number;
          p_stale_minutes: number;
        };
        Returns: {
          assignment_group_id: number;
          id: number;
          login: string;
          profile_id: string;
          repository: string;
          repository_id: number | null;
        }[];
      };
      forgejo_group_repos_needed: {
        Args: { p_instance_url: string; p_limit: number };
        Returns: {
          all_members_have_logins: boolean;
          assignment_group_id: number;
          assignment_id: number;
          class_id: number;
          logins: string[];
          name: string;
          owner: string;
          template_repo: string;
        }[];
      };
      forgejo_groups_need_grants: {
        Args: { p_group_ids: number[] };
        Returns: undefined;
      };
      forgejo_repo_archives_due: {
        Args: { p_limit: number; p_stale_minutes: number };
        Returns: {
          class_id: number;
          id: number;
          repository: string;
        }[];
      };
      forgejo_repo_token_revocable: {
        Args: { p_repository_id: number; p_user_id: string };
        Returns: boolean;
      };
      forgejo_repo_tokens_to_revoke: {
        Args: {
          p_instance_url: string;
          p_limit: number;
          p_stale_minutes: number;
        };
        Returns: {
          id: number;
          login: string;
          repository_id: number;
          user_id: string;
        }[];
      };
      forgejo_repos_needed: {
        Args: { p_instance_url: string; p_limit: number };
        Returns: {
          assignment_id: number;
          class_id: number;
          login: string;
          name: string;
          owner: string;
          profile_id: string;
          template_repo: string;
        }[];
      };
      forgejo_staff_teams: {
        Args: { p_class_id?: number; p_instance_url: string; p_limit: number };
        Returns: {
          class_id: number;
          logins: string[];
          org: string;
          repositories: string[];
          team: string;
        }[];
      };
      generate_anon_name: { Args: never; Returns: string };
      get_all_class_metrics: { Args: never; Returns: Json };
      get_assessment_export_pepper: { Args: never; Returns: string };
      get_assignment_auto_assign_coverage: {
        Args: { p_assignment_id: number };
        Returns: Json;
      };
      get_assignment_config_health: {
        Args: { p_assignment_id: number };
        Returns: Json;
      };
      get_assignment_ids_with_hand_grading: {
        Args: { p_class_id: number };
        Returns: number[];
      };
      get_assignment_llm_metrics: { Args: never; Returns: Json };
      get_assignment_repo_setup_checks: {
        Args: { p_assignment_id: number };
        Returns: Json;
      };
      get_assignment_seed_job_retry_eligibility: {
        Args: { p_assignment_id: number; p_class_id: number };
        Returns: {
          can_retry_dispatch: boolean;
          can_retry_transfer: boolean;
          seed_job_id: number;
        }[];
      };
      get_assignments_for_student_dashboard: {
        Args: { p_class_id: number; p_student_profile_id: string };
        Returns: {
          allow_not_graded_submissions: boolean;
          allow_student_formed_groups: boolean;
          archived_at: string;
          assignment_self_review_setting_id: number;
          autograder_points: number;
          class_id: number;
          created_at: string;
          description: string;
          due_date: string;
          due_date_exception_id: number;
          exception_created_at: string;
          exception_creator_id: string;
          exception_hours: number;
          exception_minutes: number;
          exception_note: string;
          exception_tokens_consumed: number;
          gradebook_column_id: number;
          grader_result_id: number;
          grader_result_max_score: number;
          grader_result_score: number;
          grader_run_failed: boolean;
          grading_rubric_id: number;
          grading_submission_review_completed_at: string;
          grading_submission_review_id: number;
          grading_total_score: number;
          group_config: Database["public"]["Enums"]["assignment_group_mode"];
          group_formation_deadline: string;
          has_autograder: boolean;
          has_handgrader: boolean;
          id: number;
          is_github_ready: boolean;
          latest_template_sha: string;
          max_group_size: number;
          max_late_tokens: number;
          meta_grading_rubric_id: number;
          min_group_size: number;
          minutes_due_after_lab: number;
          release_date: string;
          repository: string;
          repository_id: number;
          review_assignment_completed_at: string;
          review_assignment_due_date: string;
          review_assignment_id: number;
          review_submission_id: number;
          self_review_deadline_offset: number;
          self_review_enabled: boolean;
          self_review_rubric_id: number;
          self_review_setting_id: number;
          slug: string;
          student_profile_id: string;
          student_repo_prefix: string;
          student_user_id: string;
          submission_created_at: string;
          submission_id: number;
          submission_is_active: boolean;
          submission_ordinal: number;
          submission_review_completed_at: string;
          submission_review_id: number;
          template_repo: string;
          title: string;
          total_points: number;
        }[];
      };
      get_async_github_metrics: {
        Args: never;
        Returns: {
          avg_latency_ms: number;
          calls_total: number;
          class_id: number;
          errors_recent_1h: number;
          errors_total: number;
          method: string;
        }[];
      };
      get_async_queue_sizes: {
        Args: never;
        Returns: {
          async_low_priority_oldest_seconds: number;
          async_low_priority_queue_size: number;
          async_oldest_seconds: number;
          async_queue_size: number;
          discord_dlq_oldest_seconds: number;
          discord_dlq_queue_size: number;
          discord_oldest_seconds: number;
          discord_queue_size: number;
          dlq_oldest_seconds: number;
          dlq_queue_size: number;
          gradebook_row_recalculate_dlq_oldest_seconds: number;
          gradebook_row_recalculate_dlq_queue_size: number;
          gradebook_row_recalculate_oldest_seconds: number;
          gradebook_row_recalculate_queue_size: number;
          handout_sync_dlq_oldest_seconds: number;
          handout_sync_dlq_queue_size: number;
          handout_sync_oldest_seconds: number;
          handout_sync_queue_size: number;
          notification_emails_oldest_seconds: number;
          notification_emails_queue_size: number;
          repository_seed_dlq_oldest_seconds: number;
          repository_seed_dlq_queue_size: number;
          repository_seed_oldest_seconds: number;
          repository_seed_queue_size: number;
        }[];
      };
      get_bug_report_retention_purge_candidates: {
        Args: {
          p_grace_days: number;
          p_limit: number;
          p_lookback_days: number;
          p_resweep_after_hours: number;
        };
        Returns: {
          class_id: number;
          end_date: string;
        }[];
      };
      get_circuit_breaker_statuses: {
        Args: never;
        Returns: {
          is_open: boolean;
          key: string;
          open_until: string;
          scope: string;
          state: string;
          trip_count: number;
        }[];
      };
      get_common_test_errors_for_assignment: {
        Args: {
          p_assignment_id: number;
          p_limit?: number;
          p_min_occurrences?: number;
          p_test_name?: string;
          p_test_part?: string;
        };
        Returns: Json;
      };
      get_course_gemini_key_status: {
        Args: { p_class_id: number };
        Returns: Json;
      };
      get_course_grading_reminder_summary: {
        Args: { p_class_id: number };
        Returns: Json;
      };
      get_discord_circuit: {
        Args: { p_key: string; p_scope: string };
        Returns: {
          open_until: string;
          state: string;
        }[];
      };
      get_discord_circuit_breaker_statuses: {
        Args: never;
        Returns: {
          is_open: boolean;
          key: string;
          open_until: string;
          scope: string;
          state: string;
          trip_count: number;
        }[];
      };
      get_discord_membership_status_for_class: {
        Args: { p_class_id: number };
        Returns: {
          detail: string;
          discord_error_code: number;
          discord_username: string;
          email: string;
          last_observed_at: string;
          last_retry_requested_at: string;
          name: string;
          sortable_name: string;
          state: Database["public"]["Enums"]["discord_membership_state"];
          user_id: string;
        }[];
      };
      get_discord_role_sync_candidates: {
        Args: never;
        Returns: {
          class_id: number;
          discord_id: string;
          discord_server_id: string;
          role: Database["public"]["Enums"]["app_role"];
          student_join_enabled: boolean;
          user_id: string;
        }[];
      };
      get_discussion_engagement: {
        Args: { p_class_id: number };
        Returns: {
          discussion_karma: number;
          likes_given: number;
          likes_received: number;
          name: string;
          profile_id: string;
          total_posts: number;
          total_replies: number;
        }[];
      };
      get_error_pin_matches_for_submission: {
        Args: { p_submission_id: number };
        Returns: Json;
      };
      get_error_pins_for_error_pattern: {
        Args: {
          p_assignment_id: number;
          p_error_output: string;
          p_test_name: string;
        };
        Returns: Json;
      };
      get_github_api_metrics_recent: {
        Args: { p_window_seconds?: number };
        Returns: {
          avg_latency_ms: number;
          calls: number;
          class_id: number;
          method: string;
          status_code: number;
        }[];
      };
      get_github_circuit: {
        Args: { p_key: string; p_scope: string };
        Returns: {
          open_until: string;
          state: string;
        }[];
      };
      get_gradebook_column_students_bulk: {
        Args: {
          p_gradebook_column_ids: Json;
          p_limit?: number;
          p_offset?: number;
          p_student_ids: Json;
        };
        Returns: {
          class_id: number;
          created_at: string;
          gradebook_column_id: number;
          gradebook_id: number;
          id: number;
          incomplete_values: Json;
          is_droppable: boolean;
          is_excused: boolean;
          is_missing: boolean;
          is_private: boolean;
          released: boolean;
          score: number;
          score_override: number;
          score_override_note: string;
          student_id: string;
        }[];
      };
      get_gradebook_records_for_all_students: {
        Args: { p_class_id: number };
        Returns: Json;
      };
      get_gradebook_records_for_all_students_array: {
        Args: { p_class_id: number };
        Returns: Json;
      };
      get_grading_progress_for_assignment: {
        Args: { p_assignment_id: number; p_class_id: number };
        Returns: {
          completed_count: number;
          earliest_due_date: string;
          email: string;
          name: string;
          pending_count: number;
          profile_id: string;
          submissions_with_comments: number;
        }[];
      };
      get_group_assignment_late_tokens_used: {
        Args: { p_assignment_group_id: number; p_assignment_id: number };
        Returns: number;
      };
      get_instructor_dashboard_overview_metrics: {
        Args: { p_class_id: number; p_now?: string };
        Returns: {
          assignment_id: number;
          class_student_count: number;
          closed_or_resolved_regrade_requests: number;
          due_date: string;
          graded_submissions: number;
          grades_release_status: string;
          grades_released_count: number;
          grades_unreleased_count: number;
          open_regrade_requests: number;
          review_assignments_completed: number;
          review_assignments_incomplete: number;
          review_assignments_total: number;
          section: string;
          students_with_valid_extensions: number;
          students_without_submissions: number;
          submission_reviews_completed: number;
          submission_reviews_incomplete: number;
          submission_reviews_total: number;
          time_zone: string;
          title: string;
          total_submitters: number;
        }[];
      };
      get_llm_tags_breakdown: { Args: never; Returns: Json };
      get_my_help_request_creation_notification_setting: {
        Args: { p_class_id: number };
        Returns: Database["public"]["Enums"]["help_request_creation_notification"];
      };
      get_my_regrade_request_notification_setting: {
        Args: { p_class_id: number };
        Returns: Database["public"]["Enums"]["help_request_creation_notification"];
      };
      get_rubric_check_application_stats: {
        Args: {
          p_assignment_id: number;
          p_filter?: Json;
          p_review_round?: string;
        };
        Returns: Json;
      };
      get_rubric_report_cohort_members: {
        Args: {
          p_assignment_id: number;
          p_filter?: Json;
          p_review_round?: string;
        };
        Returns: number[];
      };
      get_self_review_status_for_assignment: {
        Args: { p_assignment_id: number };
        Returns: Json;
      };
      get_stuck_discord_membership_alerts: {
        Args: { p_hours?: number };
        Returns: {
          affected_users: number;
          class_id: number;
          class_name: string;
          detail: string;
          discord_error_code: number;
          guild_id: string;
          last_observed_at: string;
          oldest_first_observed_at: string;
        }[];
      };
      get_stuck_org_membership_alerts: {
        Args: { p_days?: number; p_invitation_age_days?: number };
        Returns: {
          class_id: number;
          class_slug: string;
          github_org: string;
          missing_term_dates: boolean;
          oldest_invitation: string;
          stuck_count: number;
          term_end: string;
          term_start: string;
          window_open: boolean;
        }[];
      };
      get_student_submission_feedback: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id?: number;
          p_class_id: number;
          p_student_profile_id?: string;
        };
        Returns: {
          assignment_group_id: number | null;
          assignment_id: number;
          assignment_total_points: number | null;
          created_at: string;
          grading_individual_scores: Json;
          grading_per_student_grading_totals: Json;
          grading_released_at: string | null;
          grading_review_released: boolean;
          grading_total_score: number | null;
          has_released_feedback: boolean;
          is_active: boolean;
          ordinal: number;
          submission_id: number;
        }[];
      };
      get_student_summary: {
        Args: { p_class_id: number; p_student_profile_id: string };
        Returns: Json;
      };
      get_submission_checks: {
        Args: { p_submission_id: number };
        Returns: {
          actor_login: string | null;
          class_id: number | null;
          conclusion: string | null;
          created_at: string | null;
          event_type: string;
          github_repository_id: number | null;
          head_branch: string | null;
          head_sha: string | null;
          id: number;
          payload: Json | null;
          pull_requests: Json | null;
          repository_id: number | null;
          repository_name: string;
          run_attempt: number | null;
          run_number: number | null;
          run_started_at: string | null;
          run_updated_at: string | null;
          started_at: string | null;
          status: string | null;
          triggering_actor_login: string | null;
          updated_at: string | null;
          workflow_name: string | null;
          workflow_path: string | null;
          workflow_run_id: number;
        }[];
        SetofOptions: {
          from: "*";
          to: "workflow_events";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      get_submissions_limits: {
        Args: { p_assignment_id: number };
        Returns: {
          created_at: string;
          id: number;
          max_submissions_count: number;
          max_submissions_period_secs: number;
          submissions_remaining: number;
          submissions_used: number;
        }[];
      };
      get_submissions_to_full_marks: {
        Args: { p_assignment_id: number };
        Returns: Json;
      };
      get_survey_responses_for_submission: {
        Args: { p_submission_id: number };
        Returns: {
          available_at: string;
          due_date: string;
          is_assigned: boolean;
          is_submitted: boolean;
          is_submitter: boolean;
          profile_id: string;
          profile_name: string;
          response: Json;
          submitted_at: string;
          survey_id: string;
          survey_json: Json;
          survey_status: Database["public"]["Enums"]["survey_status"];
          survey_title: string;
          updated_at: string;
        }[];
      };
      get_survey_responses_with_full_context: {
        Args: { p_class_id: number; p_survey_id: string };
        Returns: {
          class_section_id: number;
          class_section_name: string;
          group_id: number;
          group_member_count: number;
          group_name: string;
          is_submitted: boolean;
          lab_section_id: number;
          lab_section_name: string;
          mentor_email: string;
          mentor_name: string;
          mentor_profile_id: string;
          profile_email: string;
          profile_id: string;
          profile_name: string;
          response: Json;
          response_id: string;
          submitted_at: string;
        }[];
      };
      get_survey_responses_with_group_context: {
        Args: { p_class_id: number; p_survey_id: string };
        Returns: {
          group_id: number;
          group_name: string;
          is_submitted: boolean;
          mentor_name: string;
          mentor_profile_id: string;
          profile_id: string;
          profile_name: string;
          response: Json;
          response_id: string;
          submitted_at: string;
        }[];
      };
      get_survey_series_trend_data: {
        Args: { p_class_id: number; p_series_id: string };
        Returns: {
          due_date: string;
          group_id: number;
          group_name: string;
          mean_value: number;
          question_name: string;
          response_count: number;
          series_ordinal: number;
          survey_id: string;
          survey_title: string;
        }[];
      };
      get_survey_status_for_assignment: {
        Args: { p_assignment_id: number; p_profile_id: string };
        Returns: {
          available_at: string;
          due_date: string;
          is_submitted: boolean;
          submitted_at: string;
          survey_id: string;
          survey_status: Database["public"]["Enums"]["survey_status"];
          survey_title: string;
        }[];
      };
      get_system_notification_stats: {
        Args: { p_requested_by?: string };
        Returns: {
          active_notifications: number;
          notifications_by_display: Json;
          notifications_by_severity: Json;
          recent_campaigns: Json;
          total_notifications: number;
        }[];
      };
      get_test_statistics_for_assignment: {
        Args: { p_assignment_id: number };
        Returns: Json;
      };
      get_user_id_by_email: {
        Args: { email: string };
        Returns: {
          id: string;
        }[];
      };
      get_workflow_events_summary_for_class: {
        Args: { p_class_id: number };
        Returns: {
          actor_login: string | null;
          assignment_id: number | null;
          class_id: number;
          completed_at: string | null;
          conclusion: string | null;
          created_at: string;
          head_branch: string | null;
          head_sha: string | null;
          id: number;
          in_progress_at: string | null;
          profile_id: string | null;
          queue_time_seconds: number | null;
          repository_name: string | null;
          requested_at: string | null;
          run_attempt: number;
          run_number: number | null;
          run_time_seconds: number | null;
          triggering_actor_login: string | null;
          updated_at: string;
          workflow_name: string | null;
          workflow_path: string | null;
          workflow_run_id: number;
        }[];
        SetofOptions: {
          from: "*";
          to: "workflow_runs";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      get_workflow_statistics: {
        Args: { p_class_id: number; p_duration_hours?: number };
        Returns: {
          avg_queue_time_seconds: number;
          avg_run_time_seconds: number;
          class_id: number;
          completed_runs: number;
          duration_hours: number;
          error_count: number;
          error_rate: number;
          failed_runs: number;
          in_progress_runs: number;
          period_end: string;
          period_start: string;
          success_rate: number;
          total_runs: number;
        }[];
      };
      gift_tokens_to_student: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_note?: string;
          p_student_id: string;
          p_tokens_to_gift: number;
        };
        Returns: number;
      };
      github_org_invite_window_open: {
        Args: { p_archived: boolean; p_end_date: string; p_start_date: string };
        Returns: boolean;
      };
      github_team_slugify: { Args: { p_value: string }; Returns: string };
      gradebook_assignment_release_summary: {
        Args: { p_class_id: number };
        Returns: {
          assignment_id: number;
          graded_count: number;
          released_count: number;
          review_round: string;
        }[];
      };
      gradebook_auto_layout: {
        Args: { p_gradebook_id: number };
        Returns: undefined;
      };
      gradebook_auto_layout_inner: {
        Args: { p_gradebook_id: number };
        Returns: undefined;
      };
      gradebook_column_clear_public_cells: {
        Args: {
          p_class_id: number;
          p_column_id: number;
          p_queue_dependents: boolean;
          p_student_ids: string[];
        };
        Returns: string[];
      };
      gradebook_column_family_display_name: {
        Args: { p_family: string };
        Returns: string;
      };
      gradebook_column_group_create: {
        Args: { p_column_ids: number[]; p_gradebook_id: number; p_name: string };
        Returns: number;
      };
      gradebook_column_move_left: {
        Args: { p_column_id: number };
        Returns: {
          attempt_number: number | null;
          class_id: number;
          closes_at: string | null;
          created_at: string;
          dependencies: Json | null;
          description: string | null;
          external_data: Json | null;
          gradebook_id: number;
          group_id: number | null;
          id: number;
          instructor_only: boolean;
          is_locked: boolean;
          max_score: number | null;
          name: string;
          optional_for_completeness: boolean;
          pin_order: number | null;
          released: boolean;
          render_expression: string | null;
          scale: Json | null;
          score_expression: string | null;
          show_calculated_ranges: boolean;
          show_max_score: boolean;
          slug: string;
          sort_order: number | null;
          topic_id: number | null;
          updated_at: string;
        };
        SetofOptions: {
          from: "*";
          to: "gradebook_columns";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      gradebook_column_move_right: {
        Args: { p_column_id: number };
        Returns: {
          attempt_number: number | null;
          class_id: number;
          closes_at: string | null;
          created_at: string;
          dependencies: Json | null;
          description: string | null;
          external_data: Json | null;
          gradebook_id: number;
          group_id: number | null;
          id: number;
          instructor_only: boolean;
          is_locked: boolean;
          max_score: number | null;
          name: string;
          optional_for_completeness: boolean;
          pin_order: number | null;
          released: boolean;
          render_expression: string | null;
          scale: Json | null;
          score_expression: string | null;
          show_calculated_ranges: boolean;
          show_max_score: boolean;
          slug: string;
          sort_order: number | null;
          topic_id: number | null;
          updated_at: string;
        };
        SetofOptions: {
          from: "*";
          to: "gradebook_columns";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      gradebook_column_slug_family: {
        Args: { p_slug: string };
        Returns: string;
      };
      gradebook_columns_auto_group: {
        Args: { p_gradebook_id: number };
        Returns: number;
      };
      gradebook_columns_auto_group_plan: {
        Args: { p_gradebook_id: number };
        Returns: Json;
      };
      gradebook_columns_auto_group_preview: {
        Args: { p_gradebook_id: number };
        Returns: Json;
      };
      gradebook_columns_compact_groups: {
        Args: { p_gradebook_id: number };
        Returns: undefined;
      };
      gradebook_columns_reorder: {
        Args: { p_ordered_column_ids: number[] };
        Returns: undefined;
      };
      gradebook_columns_reorder_inner: {
        Args: { p_ordered_column_ids: number[] };
        Returns: undefined;
      };
      gradebook_columns_set_dependencies_and_recalculate: {
        Args: { p_columns: Json; p_gradebook_id: number };
        Returns: number;
      };
      gradebook_columns_set_group: {
        Args: { p_column_ids: number[]; p_group_id: number };
        Returns: undefined;
      };
      gradebook_columns_set_topic: {
        Args: {
          p_attempt_number: number;
          p_column_id: number;
          p_topic_id: number;
        };
        Returns: undefined;
      };
      gradebook_common_name_prefix: {
        Args: { p_names: string[] };
        Returns: string;
      };
      gradebook_common_prefix_length: {
        Args: { p_a: string; p_b: string };
        Returns: number;
      };
      gradebook_config_audit_history: {
        Args: {
          p_before?: string;
          p_before_id?: number;
          p_gradebook_id: number;
          p_limit?: number;
        };
        Returns: {
          actor_name: string | null;
          created_at: string;
          id: number;
          new: Json | null;
          old: Json | null;
          table_name: string;
          user_id: string | null;
        }[];
      };
      gradebook_enable_column_groups: {
        Args: { p_class_id: number };
        Returns: number;
      };
      gradebook_pluralize: { Args: { p_text: string }; Returns: string };
      gradebook_policy_hidden_patterns: {
        Args: { p_gradebook_id: number };
        Returns: Json;
      };
      gradebook_require_instructor: {
        Args: { p_gradebook_id: number };
        Returns: number;
      };
      gradebook_topic_create: {
        Args: { p_gradebook_id: number; p_name: string };
        Returns: number;
      };
      gradebook_topic_regenerate_standing: {
        Args: { p_topic_id: number };
        Returns: undefined;
      };
      gradebook_topic_set_standing: {
        Args: {
          p_rule: string;
          p_standing_column_id: number;
          p_topic_id: number;
        };
        Returns: number;
      };
      gradebook_topic_standing_expression: {
        Args: { p_topic_id: number };
        Returns: string;
      };
      gradebook_topics_apply_suggestion: {
        Args: { p_gradebook_id: number; p_suggestion: Json };
        Returns: number;
      };
      gradebook_topics_suggest: {
        Args: { p_gradebook_id: number };
        Returns: Json;
      };
      gradebook_update_policy_with_dependencies: {
        Args: {
          p_column_dependencies?: Json;
          p_gradebook_id: number;
          p_grading_policy: Json;
        };
        Returns: undefined;
      };
      grader_result_is_staged_preview: {
        Args: { p_grader_result_id: number };
        Returns: boolean;
      };
      group_repo_transitions_enabled: {
        Args: { p_class_id: number };
        Returns: boolean;
      };
      help_request_caller_profile: {
        Args: { p_class_id: number };
        Returns: string;
      };
      help_request_creation_notification_setting: {
        Args: { p_class_id: number; p_help_queue_id: number; p_user_id: string };
        Returns: Database["public"]["Enums"]["help_request_creation_notification"];
      };
      help_request_is_private: {
        Args: { p_help_request_id: number };
        Returns: boolean;
      };
      help_request_notification: {
        Args: {
          p_action: string;
          p_assignee_name: string;
          p_assignee_profile_id: string;
          p_class_id: number;
          p_creator_name: string;
          p_creator_profile_id: string;
          p_help_queue_id: number;
          p_help_queue_name: string;
          p_help_request_id: number;
          p_is_private: boolean;
          p_request_preview: string;
          p_status: string;
        };
        Returns: undefined;
      };
      import_gradebook_columns_and_scores: {
        Args: {
          p_class_id: number;
          p_gradebook_id: number;
          p_metadata_updates?: Json;
          p_new_columns?: Json;
          p_score_updates?: Json;
        };
        Returns: number[];
      };
      import_gradebook_scores: {
        Args: { p_class_id: number; p_updates: Json };
        Returns: boolean;
      };
      ingest_pr_submission: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id: number;
          p_auto_confirm?: boolean;
          p_base_sha?: string;
          p_head_sha?: string;
          p_pr_number: number;
          p_pr_repo: string;
          p_pr_state?: string;
          p_profile_id?: string;
        };
        Returns: number;
      };
      insert_assignment_due_date_exceptions_batch: {
        Args: { p_include_finalized?: boolean; p_rows: Json };
        Returns: number[];
      };
      insert_discord_message: {
        Args: {
          p_class_id: number;
          p_discord_channel_id: string;
          p_discord_message_id: string;
          p_resource_id: number;
          p_resource_type: string;
        };
        Returns: undefined;
      };
      insert_submission_file_with_lease: {
        Args: {
          p_assignment_group_id?: number;
          p_class_id: number;
          p_contents?: string;
          p_file_size: number;
          p_is_binary: boolean;
          p_lease_token: string;
          p_mime_type?: string;
          p_name: string;
          p_profile_id?: string;
          p_storage_key?: string;
          p_submission_id: number;
        };
        Returns: boolean;
      };
      instructor_move_student_between_groups: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_new_group_id: number | null;
          p_old_group_id: number | null;
          p_profile_id: string;
        };
        Returns: Json;
      };
      invalidate_assignment_repo_setup_from_pointer: {
        Args: {
          p_assignment_id: number;
          p_kind: Database["public"]["Enums"]["assignment_repo_kind"];
          p_reason: string;
          p_repo_full_name: string;
        };
        Returns: undefined;
      };
      invoke_bug_report_retention_purge_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_calendar_sync_background_task: { Args: never; Returns: undefined };
      invoke_discord_async_worker_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_discord_discussion_stats_update: {
        Args: never;
        Returns: undefined;
      };
      invoke_discord_reconciler_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_email_batch_processor_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_exam_async_worker_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_forgejo_reconciler_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_github_async_worker_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_github_membership_reconciler_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_github_repo_reconciler_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_gradebook_recalculation_background_task: {
        Args: never;
        Returns: undefined;
      };
      invoke_pending_storage_deletions_drain_background_task: {
        Args: never;
        Returns: undefined;
      };
      is_allowed_grader_key: {
        Args: { class: number; graderkey: string };
        Returns: boolean;
      };
      is_class_active: {
        Args: { p_archived: boolean; p_end_date: string };
        Returns: boolean;
      };
      is_in_class: {
        Args: { classid: number; userid: string };
        Returns: boolean;
      };
      is_instructor_for_class:
        | { Args: { _class_id: number; _person_id: string }; Returns: boolean }
        | { Args: { _person_id: string; classid: number }; Returns: boolean };
      is_instructor_for_student: {
        Args: { _person_id: string; _student_id: string };
        Returns: boolean;
      };
      kick_forgejo_reconciler: { Args: never; Returns: undefined };
      leave_assignment_group: {
        Args: { p_membership_id: number };
        Returns: Json;
      };
      leave_forgejo_assignment_group: {
        Args: { p_membership_id: number };
        Returns: boolean;
      };
      leave_github_assignment_group: {
        Args: { p_membership_id: number };
        Returns: boolean;
      };
      list_live_deferred_replacement_submissions: {
        Args: { p_assignment_id: number };
        Returns: {
          assignment_group_id: number | null;
          id: number;
          profile_id: string | null;
        }[];
      };
      list_open_seed_pull_requests_for_reconciliation: {
        Args: { p_limit?: number; p_min_age_minutes?: number };
        Returns: {
          assignment_id: number;
          class_id: number;
          planned_tree_sha: string;
          pr_number: number;
          repository: string;
          seed_job_id: number;
          target_default_branch: string;
          target_repository_id: number;
          updated_at: string;
        }[];
      };
      lock_submission_review_for_comment: {
        Args: { p_submission_review_id: number };
        Returns: undefined;
      };
      log_api_gateway_call: {
        Args: {
          p_class_id?: number;
          p_debug_id?: string;
          p_latency_ms?: number;
          p_message_processed_at?: string;
          p_method: string;
          p_status_code: number;
        };
        Returns: undefined;
      };
      log_flashcard_interaction: {
        Args: {
          p_action: string;
          p_card_id?: number;
          p_class_id: number;
          p_deck_id: number;
          p_duration_on_card_ms: number;
          p_student_id: string;
        };
        Returns: undefined;
      };
      log_help_request_activity: {
        Args: {
          p_activity_type: Database["public"]["Enums"]["student_help_activity_type"];
          p_class_id: number;
          p_description: string;
          p_help_request_id: number;
        };
        Returns: undefined;
      };
      lookup_push_direct_submission_for_event: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id: number;
          p_bypass_early_finalization?: boolean;
          p_profile_id?: string;
          p_push_event_id?: string;
          p_record_intent?: boolean;
          p_repository: string;
          p_repository_id: number;
          p_sha: string;
        };
        Returns: {
          created_at: string;
          id: number;
          ingestion_pending: boolean;
          is_active: boolean;
          is_not_graded: boolean;
          is_staged: boolean;
          seed_job_id: number | null;
        }[];
      };
      lti_consume_nonce: {
        Args: { p_nonce: string; p_ttl_seconds?: number };
        Returns: boolean;
      };
      lti_grade_drain_safety_net: { Args: never; Returns: undefined };
      lti_kick_grade_drain: { Args: never; Returns: undefined };
      lti_upsert_line_item: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_context_link_id: number;
          p_gradebook_column_id: number;
          p_label: string;
          p_line_item_url: string;
          p_score_maximum: number;
        };
        Returns: number;
      };
      mark_assignment_repo_setup_ready_from_pointer: {
        Args: {
          p_assignment_id: number;
          p_kind: Database["public"]["Enums"]["assignment_repo_kind"];
          p_repo_full_name: string;
          p_touch_if_ready?: boolean;
        };
        Returns: undefined;
      };
      mark_discord_invite_used: {
        Args: { p_guild_id: string; p_user_id: string };
        Returns: undefined;
      };
      mark_discussion_thread_duplicate: {
        Args: { p_duplicate_root_id: number; p_original_root_id: number };
        Returns: undefined;
      };
      mark_repository_github_ready: {
        Args: { p_repo_id: number };
        Returns: boolean;
      };
      merge_class_feature: {
        Args: { p_class_id: number; p_enabled: boolean; p_name: string };
        Returns: undefined;
      };
      merge_class_feature_as_service_role: {
        Args: { p_class_id: number; p_enabled: boolean; p_name: string };
        Returns: undefined;
      };
      merge_duplicate_class_enrollments: {
        Args: { p_class_id?: number };
        Returns: number;
      };
      metrics_assignment_repo_setup: {
        Args: never;
        Returns: {
          at_risk: number;
          class_id: string;
          count: number;
          kind: string;
          oldest_seconds: number;
          state: string;
        }[];
      };
      metrics_office_hours_queue_health: {
        Args: never;
        Returns: {
          class_id: number;
          oldest_wait_minutes: number;
          queues_active: number;
          queues_red: number;
          queues_unstaffed: number;
          requests_waiting: number;
        }[];
      };
      metrics_workflow_errors_by_category: {
        Args: { window_hours?: number };
        Returns: {
          category: string;
          class_id: string;
          count: number;
        }[];
      };
      metrics_workflow_errors_by_name: {
        Args: { window_hours?: number };
        Returns: {
          class_id: string;
          count: number;
          name: string;
        }[];
      };
      metrics_workflow_queue_percentiles: {
        Args: { window_hours?: number };
        Returns: {
          class_id: string;
          p50: number;
          p95: number;
          p99: number;
        }[];
      };
      metrics_workflow_run_percentiles: {
        Args: { window_hours?: number };
        Returns: {
          class_id: string;
          p50: number;
          p95: number;
        }[];
      };
      metrics_workflow_runs_by_conclusion: {
        Args: { window_hours?: number };
        Returns: {
          class_id: string;
          conclusion: string;
          count: number;
        }[];
      };
      notification_setting_default: {
        Args: { p_class_id: number; p_user_id: string };
        Returns: Database["public"]["Enums"]["help_request_creation_notification"];
      };
      office_hours_queue_health: {
        Args: { p_class_id: number };
        Returns: {
          helping: number;
          median_wait_seconds_today: number;
          oldest_wait_seconds: number;
          queue_id: number;
          queue_name: string;
          resolved_today: number;
          staffed_tas: number;
          unstaffed_seconds: number | null;
          waiting: number;
        }[];
      };
      only_calendar_or_discord_ids_changed: {
        Args: { new_row: Database["public"]["Tables"]["classes"]["Row"] };
        Returns: boolean;
      };
      only_discord_ids_changed: {
        Args: { new_row: Database["public"]["Tables"]["classes"]["Row"] };
        Returns: boolean;
      };
      open_discord_circuit: {
        Args: {
          p_event: string;
          p_key: string;
          p_reason?: string;
          p_retry_after_seconds?: number;
          p_scope: string;
        };
        Returns: number;
      };
      open_github_circuit: {
        Args: {
          p_event: string;
          p_key: string;
          p_reason?: string;
          p_retry_after_seconds?: number;
          p_scope: string;
        };
        Returns: number;
      };
      patch_submission_review_rubric_part_assignment: {
        Args: {
          p_rubric_part_id: number;
          p_student_profile_id: string;
          p_submission_review_id: number;
        };
        Returns: {
          checked_at: string | null;
          checked_by: string | null;
          class_id: number;
          completed_at: string | null;
          completed_by: string | null;
          created_at: string;
          grader: string | null;
          id: number;
          individual_scores: Json | null;
          meta_grader: string | null;
          name: string;
          per_student_grading_shared_base: number | null;
          per_student_grading_totals: Json | null;
          per_student_tweak_notes: Json | null;
          per_student_tweaks: Json | null;
          released: boolean;
          rubric_id: number;
          rubric_part_student_assignments: Json | null;
          submission_id: number;
          total_autograde_score: number;
          total_score: number;
          tweak: number;
          tweak_note: string | null;
          updated_at: string;
        };
        SetofOptions: {
          from: "*";
          to: "submission_reviews";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      pg_buffercache_pages: { Args: never; Returns: Record<string, unknown>[] };
      pg_buffercache_summary: { Args: never; Returns: Record<string, unknown> };
      pg_buffercache_usage_counts: {
        Args: never;
        Returns: Record<string, unknown>[];
      };
      prepare_forgejo_repo_archive: {
        Args: { p_repository: string };
        Returns: boolean;
      };
      preview_error_pin_matches: {
        Args: {
          p_assignment_id: number;
          p_class_id?: number;
          p_rule_logic?: string;
          p_rules: Json;
        };
        Returns: Json;
      };
      preview_rubric_check_deletions: {
        Args: { p_removed_check_ids: number[]; p_rubric_id: number };
        Returns: Json;
      };
      process_calendar_announcements: { Args: never; Returns: Json };
      process_course_grading_reminders: {
        Args: { p_class_id: number };
        Returns: Json;
      };
      promote_push_direct_submission: {
        Args: {
          p_bypass_early_finalization?: boolean;
          p_expected_promotion_version: number;
          p_newer_than_submission_id: number;
          p_push_event_id?: string;
          p_pushed_at?: string;
          p_record_only?: boolean;
          p_submission_id: number;
        };
        Returns: string;
      };
      promote_whatif_grader_result: {
        Args: { p_class_id: number; p_grader_result_id: number };
        Returns: Json;
      };
      prune_discussion_thread_read_status: {
        Args: { p_root: number };
        Returns: undefined;
      };
      publish_assignment_group_changes: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_groups_to_create?: Json;
          p_moves_to_fulfill?: Json;
        };
        Returns: Json;
      };
      publish_assignment_group_transitions: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_transitions: Json;
        };
        Returns: Json;
      };
      push_direct_promotion_version: {
        Args: { p_submission_id: number };
        Returns: number;
      };
      push_direct_student_promotion_version: {
        Args: { p_submission_id: number };
        Returns: number;
      };
      queue_discussion_discord_deletes: {
        Args: { p_delay_seconds?: number; p_thread_id?: number };
        Returns: number;
      };
      queue_forgejo_repo_archives: {
        Args: { p_class_ids: number[]; p_repositories: string[] };
        Returns: number;
      };
      queue_repository_syncs: {
        Args: { p_force?: boolean; p_repository_ids: number[] };
        Returns: Json;
      };
      quiz_autograde: { Args: { p_submission_id: number }; Returns: undefined };
      quiz_get_for_student: { Args: { p_assignment_id: number }; Returns: Json };
      quiz_submit: {
        Args: { p_answers: Json; p_assignment_id: number };
        Returns: number;
      };
      recalculate_gradebook_columns_in_range: {
        Args: { end_id: number; start_id: number };
        Returns: undefined;
      };
      reconcile_assignment_repo_setup: {
        Args: { p_stale_minutes?: number };
        Returns: number;
      };
      reconcile_seed_pull_request_closed: {
        Args: {
          p_base_branch?: string;
          p_closed_without_merge?: boolean;
          p_error?: string;
          p_keep_repository_metadata?: boolean;
          p_lease_owner_token?: string;
          p_merge_commit_sha?: string;
          p_merged: boolean;
          p_pr_number: number;
          p_repository_id: number;
          p_seed_job_id: number;
          p_tree_matches?: boolean;
        };
        Returns: Json;
      };
      reconcile_stale_org_invitations: {
        Args: {
          p_max?: number;
          p_max_per_class?: number;
          p_new_role_grace_minutes?: number;
          p_stale_days?: number;
        };
        Returns: number;
      };
      reconcile_stuck_discord_memberships: {
        Args: { p_limit?: number; p_stale_minutes?: number };
        Returns: number;
      };
      reconcile_stuck_repo_creations: {
        Args: { p_stale_minutes?: number };
        Returns: number;
      };
      record_assignment_repo_setup_event: {
        Args: {
          p_assignment_id: number;
          p_claim_token?: string;
          p_error?: string;
          p_event: string;
          p_expected_generation?: number;
          p_increment_failures?: boolean;
          p_kind: Database["public"]["Enums"]["assignment_repo_kind"];
          p_repo_full_name?: string;
        };
        Returns: string;
      };
      record_bug_report_retention_purge: {
        Args: {
          p_class_id: number;
          p_feedback_deleted: number;
          p_replays_deleted: number;
        };
        Returns: undefined;
      };
      record_discord_async_error: {
        Args: { p_error_data: Json; p_guild_id: string; p_method: string };
        Returns: undefined;
      };
      record_discord_membership_status: {
        Args: {
          p_class_id: number;
          p_detail?: string;
          p_discord_error_code?: number;
          p_guild_id: string;
          p_observed_discord_id: string;
          p_state: Database["public"]["Enums"]["discord_membership_state"];
          p_user_id: string;
        };
        Returns: undefined;
      };
      record_forgejo_repo_token: {
        Args: {
          p_instance_url: string;
          p_repository_id: number;
          p_user_id: string;
        };
        Returns: undefined;
      };
      record_forgejo_staff_team: {
        Args: {
          p_class_id: number;
          p_instance_url: string;
          p_org: string;
          p_team: string;
          p_team_id: number;
        };
        Returns: undefined;
      };
      record_github_async_error: {
        Args: { p_error_data: Json; p_method: string; p_org: string };
        Returns: undefined;
      };
      record_missing_required_files_rejection: {
        Args: {
          p_error_message: string;
          p_lease_token: string;
          p_submission_id: number;
        };
        Returns: undefined;
      };
      record_rejected_push_submission: {
        Args: {
          p_assignment_group_id?: number;
          p_assignment_id: number;
          p_class_id: number;
          p_error_data: Json;
          p_error_name: string;
          p_is_not_graded?: boolean;
          p_profile_id?: string;
          p_repository: string;
          p_repository_id: number;
          p_sha: string;
        };
        Returns: Json;
      };
      record_seed_merge_branch_left: {
        Args: {
          p_before_sha: string;
          p_forced?: boolean;
          p_left_at: string;
          p_repository_id: number;
        };
        Returns: undefined;
      };
      recount_discussion_thread_children: {
        Args: { p_roots: number[] };
        Returns: undefined;
      };
      refresh_realtime_subscription: {
        Args: {
          p_channel: string;
          p_client_id: string;
          p_lease_seconds?: number;
        };
        Returns: undefined;
      };
      register_realtime_subscription: {
        Args: {
          p_channel: string;
          p_class_id?: number;
          p_client_id: string;
          p_lease_seconds?: number;
          p_profile_id?: string;
        };
        Returns: undefined;
      };
      regrade_claim_preview_run: {
        Args: { p_generation: number; p_repository_id: number; p_sha: string };
        Returns: number;
      };
      regrade_fail_preview_run: {
        Args: {
          p_generation: number;
          p_reason?: string;
          p_repository_id: number;
          p_run_url?: string;
          p_sha: string;
        };
        Returns: undefined;
      };
      regrade_finalize_preview_result: {
        Args: { p_grader_result_id: number };
        Returns: boolean;
      };
      regrade_release_preview_run: {
        Args: { p_candidate_id: number; p_generation: number };
        Returns: undefined;
      };
      regrade_request_notification_setting: {
        Args: { p_class_id: number; p_user_id: string };
        Returns: Database["public"]["Enums"]["help_request_creation_notification"];
      };
      regrade_reserve_preview_run: {
        Args: { p_batch_id?: number; p_repository_id: number; p_sha: string };
        Returns: Json;
      };
      release_all_grading_reviews_for_assignment: {
        Args: { assignment_id: number };
        Returns: number;
      };
      release_code_walk_reviews_for_assignment: {
        Args: { p_assignment_id: number };
        Returns: number;
      };
      release_grading_reviews_for_submissions: {
        Args: { p_assignment_id: number; p_submission_ids: number[] };
        Returns: number;
      };
      release_grading_reviews_if_self_review_matches: {
        Args: {
          p_allowed_statuses: string[];
          p_assignment_id: number;
          p_submission_ids: number[];
        };
        Returns: Json;
      };
      release_instructor_only_gradebook_column: {
        Args: { p_column_id: number };
        Returns: undefined;
      };
      release_repository_git_lease: {
        Args: { p_owner_token: string; p_repository_id: number };
        Returns: boolean;
      };
      release_submission_ingestion_lease: {
        Args: { p_lease_token: string; p_submission_id: number };
        Returns: boolean;
      };
      remove_course_gemini_key: { Args: { p_class_id: number }; Returns: Json };
      renew_repository_git_lease: {
        Args: {
          p_owner_token: string;
          p_repository_id: number;
          p_ttl_seconds?: number;
        };
        Returns: boolean;
      };
      renew_submission_ingestion_lease: {
        Args: { p_lease_token: string; p_submission_id: number };
        Returns: boolean;
      };
      reopen_seed_pull_request: {
        Args: {
          p_pr_number: number;
          p_repository_id: number;
          p_seed_job_id: number;
        };
        Returns: Json;
      };
      reorder_surveys_in_series: {
        Args: { p_ordinal_updates: Json; p_series_id: string };
        Returns: undefined;
      };
      repo_ids_with_dead_lettered_create: {
        Args: never;
        Returns: {
          dead_lettered_at: string;
          repo_id: string;
        }[];
      };
      repo_ids_with_queued_create: { Args: never; Returns: string[] };
      repo_source_name: { Args: { p_name: string }; Returns: string };
      request_discord_reinvite: {
        Args: { p_class_id: number; p_user_id?: string };
        Returns: {
          channels_repaired: number;
          queued: number;
          roles_repaired: number;
        }[];
      };
      requeue_uncreated_repositories: {
        Args: { p_assignment_id: number };
        Returns: undefined;
      };
      reserve_github_staff_repo: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_is_grader: boolean;
          p_latest_template_sha?: string;
          p_repository: string;
          p_upstream_repo?: string;
        };
        Returns: undefined;
      };
      reset_all_flashcard_progress: {
        Args: { p_card_ids: number[]; p_class_id: number; p_student_id: string };
        Returns: undefined;
      };
      reset_error_pin_matches: {
        Args: { p_error_pin_id: number };
        Returns: Json;
      };
      resolve_calendar_event_queues: {
        Args: { p_class_id?: number };
        Returns: undefined;
      };
      resolve_class_template_repos: {
        Args: { p_class_id: number };
        Returns: {
          handout_template_repo: string;
          solution_template_repo: string;
        }[];
      };
      resolve_effective_template_repo: {
        Args: {
          p_constant: string;
          p_guc_name: string;
          p_org_default: string;
          p_override: string;
        };
        Returns: string;
      };
      retry_assignment_repo_setup: {
        Args: {
          p_assignment_id: number;
          p_kind: Database["public"]["Enums"]["assignment_repo_kind"];
        };
        Returns: number;
      };
      retry_repository_creation: {
        Args: { p_repository_id: number };
        Returns: number;
      };
      retry_repository_seed_dispatch: {
        Args: { p_seed_job_id: number };
        Returns: Json;
      };
      retry_repository_seed_job: {
        Args: { p_seed_job_id: number };
        Returns: Json;
      };
      revoke_testing_center_api_token: {
        Args: { p_token_id: string };
        Returns: boolean;
      };
      rubric_check_options_non_negative: {
        Args: { p_data: Json };
        Returns: boolean;
      };
      run_auto_assign_reviews_for_assignment: {
        Args: { p_assignment_id: number };
        Returns: Json;
      };
      safe_broadcast: {
        Args: {
          p_channel: string;
          p_event: string;
          p_payload: Json;
          p_private: boolean;
        };
        Returns: undefined;
      };
      safe_regex_match: {
        Args: { p_pattern: string; p_text: string };
        Returns: boolean;
      };
      sanitize_repo_name_component: { Args: { raw: string }; Returns: string };
      save_error_pin: {
        Args: { p_error_pin: Json; p_rules: Json };
        Returns: Json;
      };
      save_forgejo_group_repo: {
        Args: {
          p_assignment_group_id: number;
          p_granted: string[];
          p_instance_url: string;
          p_repository: string;
        };
        Returns: boolean;
      };
      seed_claim_dispatch_run: {
        Args: {
          p_generation: number;
          p_repository_id: number;
          p_run_attempt: number;
          p_run_id: number;
          p_seed_job_id: number;
          p_sha: string;
        };
        Returns: Json;
      };
      seed_claim_push_direct_ingestion: {
        Args: {
          p_claim_token: string;
          p_generation: number;
          p_seed_job_id: number;
        };
        Returns: Json;
      };
      seed_default_class_roles: {
        Args: { p_class_id: number };
        Returns: undefined;
      };
      seed_fail_workflow_run: {
        Args: {
          p_error: string;
          p_generation: number;
          p_repository_id: number;
          p_seed_job_id: number;
          p_sha: string;
        };
        Returns: boolean;
      };
      seed_mark_grading_dispatch_outcome: {
        Args: {
          p_error?: string;
          p_generation: number;
          p_only_if_unclaimed_submission?: boolean;
          p_seed_job_id: number;
          p_status: string;
        };
        Returns: boolean;
      };
      seed_mark_grading_dispatched: {
        Args: { p_generation: number; p_seed_job_id: number };
        Returns: boolean;
      };
      seed_repair_sweep: { Args: never; Returns: number };
      seed_reserve_grading_dispatch: {
        Args: { p_seed_job_id: number };
        Returns: Json;
      };
      seed_retire_stale_push_direct_submission: {
        Args: {
          p_claim_token: string;
          p_generation: number;
          p_seed_job_id: number;
          p_submission_id: number;
        };
        Returns: Json;
      };
      self_review_statuses: {
        Args: { p_assignment_id: number; p_self_review_rubric_id: number };
        Returns: {
          status: string;
          student_profile_id: string;
        }[];
      };
      send_signup_welcome_message: {
        Args: { p_user_id: string };
        Returns: boolean;
      };
      set_class_template_overrides: {
        Args: { p_class_id: number; p_handout?: string; p_solution?: string };
        Returns: undefined;
      };
      set_course_gemini_key: {
        Args: { p_api_key: string; p_class_id: number };
        Returns: Json;
      };
      set_discussion_thread_topic: {
        Args: { p_thread_id: number; p_topic_id: number };
        Returns: undefined;
      };
      set_discussion_thread_visibility: {
        Args: { p_instructors_only: boolean; p_thread_id: number };
        Returns: undefined;
      };
      set_gradebook_column_students_released: {
        Args: { p_column_id: number; p_released: boolean; p_student_ids: Json };
        Returns: undefined;
      };
      set_help_queue_notification_override: {
        Args: {
          p_help_queue_id: number;
          p_setting?: Database["public"]["Enums"]["help_request_creation_notification"];
        };
        Returns: undefined;
      };
      set_pr_state: {
        Args: {
          p_assignment_id: number;
          p_pr_number: number;
          p_pr_repo: string;
          p_pr_state: string;
        };
        Returns: undefined;
      };
      should_notify_help_request_creation: {
        Args: { p_class_id: number; p_help_queue_id: number; p_user_id: string };
        Returns: boolean;
      };
      should_notify_help_request_creation_batch: {
        Args: {
          p_class_ids: number[];
          p_help_queue_ids: number[];
          p_user_ids: string[];
        };
        Returns: {
          class_id: number;
          help_queue_id: number;
          notify: boolean;
          user_id: string;
        }[];
      };
      sis_sync_enrollment: {
        Args: { p_class_id: number; p_roster_data: Json; p_sync_options?: Json };
        Returns: Json;
      };
      skip_deadline_regrade: {
        Args: { p_candidate_id: number };
        Returns: undefined;
      };
      soft_delete_survey: {
        Args: { p_survey_id: string; p_survey_logical_id: string };
        Returns: undefined;
      };
      store_discord_channel_if_current: {
        Args: {
          p_channel_type: Database["public"]["Enums"]["discord_channel_type"];
          p_class_id: number;
          p_discord_channel_id: string;
          p_guild_id: string;
          p_resource_id?: number;
        };
        Returns: {
          stored: boolean;
          superseded: boolean;
        }[];
      };
      store_discord_role_if_current: {
        Args: {
          p_class_id: number;
          p_discord_role_id: string;
          p_guild_id: string;
          p_role_type: string;
        };
        Returns: {
          stored: boolean;
          superseded: boolean;
        }[];
      };
      submission_is_staged_preview: {
        Args: { p_submission_id: number };
        Returns: boolean;
      };
      submission_promote_to_active: {
        Args: {
          p_expected_active_submission_id?: number;
          p_submission_id: number;
        };
        Returns: string;
      };
      submission_review_rubric_id_for_released_comment: {
        Args: { p_submission_id: number; p_submission_review_id: number };
        Returns: number;
      };
      submission_set_active: {
        Args: { _submission_id: number };
        Returns: boolean;
      };
      submit_ai_help_feedback: {
        Args: {
          p_class_id: number;
          p_comment?: string;
          p_context_type: string;
          p_rating: string;
          p_resource_id: number;
        };
        Returns: Json;
      };
      survey_allows_response_editing: {
        Args: { p_survey_id: string };
        Returns: boolean;
      };
      survey_apply_completion: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_profile_id: string;
          p_revoke: boolean;
        };
        Returns: undefined;
      };
      survey_duplicate_question_names: {
        Args: { p_json: Json };
        Returns: string[];
      };
      survey_json_unwrapped: { Args: { p_json: Json }; Returns: Json };
      survey_question_answer_key: { Args: { p_el: Json }; Returns: string };
      survey_question_name_entries: {
        Args: { p_elements: Json; p_path: string; p_scope: string };
        Returns: {
          name: string;
          scope: string;
        }[];
      };
      sync_calendar_events: {
        Args: {
          p_calendar_type: string;
          p_class_id: number;
          p_has_discord_server?: boolean;
          p_parsed_events: Json;
        };
        Returns: Json;
      };
      sync_discord_users_if_roles_complete: {
        Args: { p_class_id: number };
        Returns: boolean;
      };
      sync_existing_users_after_roles_created: {
        Args: { p_class_id: number };
        Returns: undefined;
      };
      sync_lab_section_meetings: {
        Args: { lab_section_id_param: number };
        Returns: undefined;
      };
      sync_repo_permissions_for_student: {
        Args: { p_class_id: number; p_user_id: string };
        Returns: undefined;
      };
      sync_staff_github_team: {
        Args: { class_id: number; user_id?: string };
        Returns: undefined;
      };
      sync_student_github_team: {
        Args: { class_id: number; user_id?: string };
        Returns: undefined;
      };
      test_discussion_thread_insert_performance: {
        Args: {
          num_inserts?: number;
          test_author_id: string;
          test_class_id: number;
          test_topic_id: number;
        };
        Returns: {
          duration_ms: number;
          inserts_per_second: number;
          operation: string;
        }[];
      };
      toggle_discussion_thread_author_anonymity: {
        Args: { p_make_anonymous: boolean; p_thread_id: number };
        Returns: undefined;
      };
      trigger_discord_role_sync_for_user: {
        Args: { p_class_id?: number };
        Returns: Json;
      };
      trigger_lti_roster_sync: { Args: never; Returns: undefined };
      trigger_sis_sync: { Args: { p_class_id?: number }; Returns: Json };
      try_sanitize_repo_name_component: {
        Args: { raw: string };
        Returns: string;
      };
      unregister_realtime_subscription: {
        Args: { p_channel: string; p_client_id: string };
        Returns: undefined;
      };
      unrelease_all_grading_reviews_for_assignment: {
        Args: { assignment_id: number };
        Returns: number;
      };
      unrelease_code_walk_reviews_for_assignment: {
        Args: { p_assignment_id: number };
        Returns: number;
      };
      unrelease_grading_reviews_for_submissions: {
        Args: { p_assignment_id: number; p_submission_ids: number[] };
        Returns: number;
      };
      unrelease_grading_reviews_if_self_review_matches: {
        Args: {
          p_allowed_statuses: string[];
          p_assignment_id: number;
          p_submission_ids: number[];
        };
        Returns: Json;
      };
      update_api_gateway_call: {
        Args: { p_latency_ms?: number; p_log_id: number; p_status_code: number };
        Returns: undefined;
      };
      update_card_progress: {
        Args: {
          p_card_id: number;
          p_class_id: number;
          p_is_mastered: boolean;
          p_student_id: string;
        };
        Returns: undefined;
      };
      update_class_late_tokens_per_student: {
        Args: { p_class_id: number; p_late_tokens_per_student: number };
        Returns: undefined;
      };
      update_class_section_name: {
        Args: { p_class_section_id: number; p_name: string };
        Returns: boolean;
      };
      update_class_section_time_zone: {
        Args: { p_class_section_id: number; p_time_zone: string };
        Returns: boolean;
      };
      update_gradebook_column_student_with_recalc: {
        Args: { p_id: number; p_updates: Json };
        Returns: undefined;
      };
      update_gradebook_column_students_batch_with_recalc: {
        Args: { p_updates: Json[] };
        Returns: Json;
      };
      update_gradebook_row: {
        Args: {
          p_class_id: number;
          p_expected_version: number;
          p_gradebook_id: number;
          p_is_private: boolean;
          p_student_id: string;
          p_updates: Json[];
        };
        Returns: number;
      };
      update_gradebook_rows_batch: {
        Args: { p_batch_updates: Json[] };
        Returns: Json;
      };
      update_regrade_request_points: {
        Args: {
          closed_points?: number;
          profile_id: string;
          regrade_request_id: number;
          resolved_points?: number;
        };
        Returns: boolean;
      };
      update_regrade_request_status: {
        Args: {
          closed_points?: number;
          new_status: Database["public"]["Enums"]["regrade_status"];
          p_line?: number;
          p_submission_artifact_id?: number;
          p_submission_file_id?: number;
          profile_id: string;
          regrade_request_id: number;
          resolved_points?: number;
        };
        Returns: boolean;
      };
      update_repository_metadata_with_lease: {
        Args: {
          p_check_expected_desired_handout_sha?: boolean;
          p_check_expected_synced_handout_sha?: boolean;
          p_check_expected_synced_repo_sha?: boolean;
          p_clear_desired_handout_sha?: boolean;
          p_clear_sync_block?: boolean;
          p_clear_synced_handout_sha?: boolean;
          p_clear_verified_handout_sha?: boolean;
          p_desired_handout_sha?: string | null;
          p_expected_desired_handout_sha?: string | null;
          p_expected_sync_msg_id?: number | null;
          p_expected_synced_handout_sha?: string | null;
          p_expected_synced_repo_sha?: string | null;
          p_owner_token: string;
          p_repository_id: number;
          p_sync_block_reason?: string | null;
          p_sync_blocked_at?: string | null;
          p_sync_data?: Json | null;
          p_synced_handout_sha?: string | null;
          p_synced_repo_sha?: string | null;
          p_verified_handout_sha?: string | null;
        };
        Returns: boolean;
      };
      update_rubric_full: { Args: { p_rubric: Json }; Returns: string };
      update_rubric_full_with_report: {
        Args: {
          p_confirm_delete_check_ids?: number[];
          p_expected_active_comment_count?: number;
          p_expected_active_item_keys?: string[];
          p_previewed_at?: string;
          p_rubric: Json;
        };
        Returns: Json;
      };
      update_sis_sync_status: {
        Args: {
          p_course_id: number;
          p_course_section_id?: number;
          p_lab_section_id?: number;
          p_sync_message?: string;
          p_sync_status?: string;
        };
        Returns: number;
      };
      update_testing_center_desk_settings: {
        Args: {
          p_allow_late_check_in?: boolean;
          p_check_in_lead_minutes?: number;
          p_hid_config?: Json;
          p_locations_config?: Json;
          p_photo_idle_clear_seconds?: number;
          p_testing_center_id: number;
        };
        Returns: {
          allow_late_check_in: boolean;
          check_in_lead_minutes: number;
          created_at: string;
          enabled: boolean;
          hid_config: Json;
          id: number;
          locations_config: Json;
          name: string;
          photo_idle_clear_seconds: number;
          prairietest_base_url: string;
          prairietest_center_id: string;
          prairietest_token_key: string | null;
          slug: string;
          time_zone: string;
          updated_at: string;
        };
        SetofOptions: {
          from: "*";
          to: "testing_centers";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      upsert_assignment_leaderboard_entry: {
        Args: {
          p_assignment_id: number;
          p_class_id: number;
          p_max_score: number;
          p_public_profile_id: string;
          p_score: number;
          p_submission_id: number;
        };
        Returns: undefined;
      };
      upsert_github_deployment: {
        Args: {
          p_class_id: number;
          p_creator_login?: string;
          p_environment?: string;
          p_github_deployment_id?: number;
          p_github_deployment_status_id?: number;
          p_payload?: Json;
          p_repository_id?: number;
          p_repository_name: string;
          p_sha?: string;
          p_state?: string;
          p_target_url?: string;
        };
        Returns: number;
      };
      user_can_see_help_request: {
        Args: { p_help_request_id: number; p_user_id: string };
        Returns: boolean;
      };
      user_can_see_regrade_request: {
        Args: { p_regrade_request_id: number; p_user_id: string };
        Returns: boolean;
      };
      user_class_capabilities: {
        Args: never;
        Returns: {
          capability: string;
          class_id: number;
        }[];
      };
      user_class_ids_with_capability: {
        Args: { p_capability: string };
        Returns: number[];
      };
      user_is_in_help_request: {
        Args: { p_help_request_id: number; p_user_id?: string };
        Returns: boolean;
      };
      user_testing_center_ids: {
        Args: {
          min_role?: Database["public"]["Enums"]["testing_center_staff_role"];
        };
        Returns: number[];
      };
      vacuum_health_check: {
        Args: never;
        Returns: {
          check_name: string;
          detail: string;
          relname: string;
          severity: string;
        }[];
      };
    };
    Enums: {
      allowed_modes: "private" | "public" | "question" | "note";
      app_role: "admin" | "instructor" | "grader" | "student";
      assignment_group_join_status: "pending" | "approved" | "rejected" | "withdrawn";
      assignment_group_mode: "individual" | "groups" | "both";
      assignment_repo_kind: "handout" | "solution";
      assignment_repo_mode:
        | "none"
        | "template_only_staff"
        | "template_with_student_forks"
        | "fork_from_prior_assignment"
        | "no_submission";
      assignment_repo_setup_state: "queued" | "in_progress" | "ready" | "failed" | "skipped";
      assignment_type: "code" | "quiz" | "exam" | "survey";
      day_of_week: "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday";
      discord_channel_type:
        | "general"
        | "assignment"
        | "lab"
        | "office_hours"
        | "regrades"
        | "scheduling"
        | "operations"
        | "forum";
      discord_membership_state: "in_guild" | "not_joined" | "cannot_invite";
      discord_resource_type: "help_request" | "regrade_request" | "discussion_thread";
      discussion_discord_notification_type: "all" | "followed_only" | "none";
      discussion_notification_type: "immediate" | "digest" | "disabled";
      error_pin_rule_target:
        | "grader_output_student"
        | "grader_output_hidden"
        | "lint_output"
        | "test_name"
        | "test_part"
        | "test_output"
        | "test_hidden_output"
        | "test_score_range"
        | "grader_score_range"
        | "lint_failed";
      feedback_visibility: "visible" | "hidden" | "after_due_date" | "after_published";
      flashcard_actions:
        | "deck_viewed"
        | "card_prompt_viewed"
        | "card_answer_viewed"
        | "card_marked_got_it"
        | "card_marked_keep_trying"
        | "card_returned_to_deck"
        | "deck_progress_reset_all"
        | "deck_progress_reset_card";
      github_async_method:
        | "sync_student_team"
        | "sync_staff_team"
        | "create_repo"
        | "sync_repo_permissions"
        | "archive_repo_and_lock"
        | "rerun_autograder"
        | "sync_repo_to_handout"
        | "fetch_repo_analytics"
        | "setup_handout_repo"
        | "setup_solution_repo";
      help_queue_type: "text" | "video" | "in_person";
      help_request_creation_notification: "all" | "only_active_queue" | "none";
      help_request_escalation_source: "staff" | "student";
      help_request_resolution_status: "self_solved" | "staff_helped" | "peer_helped" | "no_time" | "other";
      help_request_status: "open" | "in_progress" | "resolved" | "closed";
      location_type: "remote" | "in_person" | "hybrid";
      moderation_action_type: "warning" | "temporary_ban" | "permanent_ban";
      pr_identification_mode: "base_branch" | "branch_convention" | "manual";
      proctor_check_in_action: "check_in" | "undo_check_in" | "lookup_ok" | "lookup_rejected";
      proctor_check_in_method: "card_tap" | "manual_nuid" | "manual_email";
      regrade_status: "draft" | "opened" | "resolved" | "escalated" | "closed";
      repo_analytics_fetch_status: "idle" | "fetching" | "completed" | "error";
      repo_analytics_item_type: "issue" | "pr" | "commit" | "issue_comment" | "pr_review_comment";
      repo_analytics_kpi_category:
        | "issues_opened"
        | "issues_closed"
        | "issue_comments"
        | "prs_opened"
        | "pr_review_comments"
        | "commits";
      review_round: "self-review" | "grading-review" | "meta-grading-review" | "code-walk";
      rubric_check_student_visibility: "always" | "if_released" | "if_applied" | "never";
      rubric_comment_points_source: "check" | "option" | "custom";
      student_help_activity_type:
        | "request_created"
        | "request_updated"
        | "message_sent"
        | "request_resolved"
        | "video_joined"
        | "video_left"
        | "request_escalated";
      submission_mode: "push" | "pr";
      survey_status: "draft" | "published" | "closed";
      survey_type: "assign_all" | "specific" | "peer";
      template_scope: "global" | "course";
      testing_center_staff_role: "center_admin" | "proctor";
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  pgmq_public: {
    Enums: {}
  },
  public: {
    Enums: {
      allowed_modes: ["private", "public", "question", "note"],
      app_role: ["admin", "instructor", "grader", "student"],
      assignment_group_join_status: ["pending", "approved", "rejected", "withdrawn"],
      assignment_group_mode: ["individual", "groups", "both"],
      assignment_repo_kind: ["handout", "solution"],
      assignment_repo_mode: [
        "none",
        "template_only_staff",
        "template_with_student_forks",
        "fork_from_prior_assignment",
        "no_submission"
      ],
      assignment_repo_setup_state: ["queued", "in_progress", "ready", "failed", "skipped"],
      assignment_type: ["code", "quiz", "exam", "survey"],
      day_of_week: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
      discord_channel_type: [
        "general",
        "assignment",
        "lab",
        "office_hours",
        "regrades",
        "scheduling",
        "operations",
        "forum"
      ],
      discord_membership_state: ["in_guild", "not_joined", "cannot_invite"],
      discord_resource_type: ["help_request", "regrade_request", "discussion_thread"],
      discussion_discord_notification_type: ["all", "followed_only", "none"],
      discussion_notification_type: ["immediate", "digest", "disabled"],
      error_pin_rule_target: [
        "grader_output_student",
        "grader_output_hidden",
        "lint_output",
        "test_name",
        "test_part",
        "test_output",
        "test_hidden_output",
        "test_score_range",
        "grader_score_range",
        "lint_failed"
      ],
      feedback_visibility: ["visible", "hidden", "after_due_date", "after_published"],
      flashcard_actions: [
        "deck_viewed",
        "card_prompt_viewed",
        "card_answer_viewed",
        "card_marked_got_it",
        "card_marked_keep_trying",
        "card_returned_to_deck",
        "deck_progress_reset_all",
        "deck_progress_reset_card"
      ],
      github_async_method: [
        "sync_student_team",
        "sync_staff_team",
        "create_repo",
        "sync_repo_permissions",
        "archive_repo_and_lock",
        "rerun_autograder",
        "sync_repo_to_handout",
        "fetch_repo_analytics",
        "setup_handout_repo",
        "setup_solution_repo"
      ],
      help_queue_type: ["text", "video", "in_person"],
      help_request_creation_notification: ["all", "only_active_queue", "none"],
      help_request_escalation_source: ["staff", "student"],
      help_request_resolution_status: ["self_solved", "staff_helped", "peer_helped", "no_time", "other"],
      help_request_status: ["open", "in_progress", "resolved", "closed"],
      location_type: ["remote", "in_person", "hybrid"],
      moderation_action_type: ["warning", "temporary_ban", "permanent_ban"],
      pr_identification_mode: ["base_branch", "branch_convention", "manual"],
      proctor_check_in_action: ["check_in", "undo_check_in", "lookup_ok", "lookup_rejected"],
      proctor_check_in_method: ["card_tap", "manual_nuid", "manual_email"],
      regrade_status: ["draft", "opened", "resolved", "escalated", "closed"],
      repo_analytics_fetch_status: ["idle", "fetching", "completed", "error"],
      repo_analytics_item_type: ["issue", "pr", "commit", "issue_comment", "pr_review_comment"],
      repo_analytics_kpi_category: [
        "issues_opened",
        "issues_closed",
        "issue_comments",
        "prs_opened",
        "pr_review_comments",
        "commits"
      ],
      review_round: ["self-review", "grading-review", "meta-grading-review", "code-walk"],
      rubric_check_student_visibility: ["always", "if_released", "if_applied", "never"],
      rubric_comment_points_source: ["check", "option", "custom"],
      student_help_activity_type: [
        "request_created",
        "request_updated",
        "message_sent",
        "request_resolved",
        "video_joined",
        "video_left",
        "request_escalated"
      ],
      submission_mode: ["push", "pr"],
      survey_status: ["draft", "published", "closed"],
      survey_type: ["assign_all", "specific", "peer"],
      template_scope: ["global", "course"],
      testing_center_staff_role: ["center_admin", "proctor"]
    }
  }
} as const;
