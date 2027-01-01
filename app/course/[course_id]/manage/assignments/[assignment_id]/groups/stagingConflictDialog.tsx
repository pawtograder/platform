import { Button, Dialog, Portal, Text, VStack } from "@chakra-ui/react";
import { useGroupManagement } from "./GroupManagementContext";

/** Asks what to do with the staged changes when the instructor starts on the other kind (#1278). */
export function StagingConflictDialog({ canPublish, onPublish }: { canPublish: boolean; onPublish: () => void }) {
  const { stagingConflict, resolveStagingConflict } = useGroupManagement();
  const cancel = () => resolveStagingConflict(false);
  return (
    <Dialog.Root
      open={stagingConflict !== null}
      onOpenChange={(e) => !e.open && cancel()}
      placement="center"
      role="alertdialog"
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Publish or clear your staged changes first</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <VStack align="stretch" gap={2}>
                <Text>
                  {stagingConflict?.staged === "transition"
                    ? "You have staged group splits or merges. Moves and new groups can't be published together with them."
                    : "You have staged moves or new groups. Splits, merges and imports can't be published together with them."}
                </Text>
                <Text>Clearing discards what is staged and continues with what you were doing.</Text>
              </VStack>
            </Dialog.Body>
            <Dialog.Footer>
              <Button variant="outline" colorPalette="gray" onClick={cancel}>
                Cancel
              </Button>
              <Button variant="outline" colorPalette="red" onClick={() => resolveStagingConflict(true)}>
                Clear staged changes
              </Button>
              {canPublish && (
                <Button
                  colorPalette="green"
                  onClick={() => {
                    cancel();
                    onPublish();
                  }}
                >
                  Publish staged changes
                </Button>
              )}
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
