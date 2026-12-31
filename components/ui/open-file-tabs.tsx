"use client";

import { SubmissionFile } from "@/utils/supabase/DatabaseTypes";
import { chakra, Flex, Icon, Text } from "@chakra-ui/react";
import { useRef, type ReactNode } from "react";
import { FaTimes } from "react-icons/fa";

const focusRing = { outline: "2px solid", outlineColor: "fg.info", outlineOffset: "-2px" };

/**
 * A VS Code-style strip of the open files. `extra` renders trailing controls (e.g. split editor).
 *
 * Plain buttons in a named group, not a `tablist`: each file has two controls (show and close), and
 * a `tab` may not contain another control.
 */
export function OpenFileTabs({
  files,
  activeId,
  onSelect,
  onClose,
  extra
}: {
  files: SubmissionFile[];
  activeId: number | null;
  onSelect: (id: number) => void;
  onClose: (id: number) => void;
  extra?: ReactNode;
}) {
  const stripRef = useRef<HTMLDivElement>(null);

  const close = (index: number) => {
    // The close button is about to go away, so hand focus to a neighbour first.
    const neighbour = files[index + 1] ?? files[index - 1];
    if (neighbour) {
      stripRef.current?.querySelector<HTMLElement>(`[data-tab-file-id="${neighbour.id}"] button`)?.focus();
    }
    onClose(files[index].id);
  };

  return (
    <Flex
      ref={stripRef}
      bg="bg.subtle"
      borderBottom="1px solid"
      borderColor="border.emphasized"
      alignItems="stretch"
      overflowX="auto"
      flexShrink={0}
      role="group"
      aria-label="Open files"
    >
      {files.map((f, index) => {
        const isActive = f.id === activeId;
        const name = f.name.split("/").pop() || f.name;
        return (
          <Flex
            key={f.id}
            data-tab-file-id={f.id}
            data-active={isActive ? "true" : undefined}
            alignItems="stretch"
            minW="fit-content"
            bg={isActive ? "bg.default" : "transparent"}
            borderRight="1px solid"
            borderColor="border.emphasized"
            borderBottom={isActive ? "2px solid" : "2px solid transparent"}
            borderBottomColor={isActive ? "fg.info" : "transparent"}
          >
            <chakra.button
              type="button"
              aria-current={isActive ? "true" : undefined}
              onClick={() => onSelect(f.id)}
              cursor="pointer"
              pl={3}
              pr={files.length > 1 ? 1 : 3}
              py={1.5}
              _focusVisible={focusRing}
            >
              <Text as="span" fontSize="sm" fontWeight={isActive ? "semibold" : "normal"} lineClamp={1} maxW="180px">
                {name}
              </Text>
            </chakra.button>
            {/* The last open file stays on screen, so closing its tab would only lose the tab. */}
            {files.length > 1 && (
              <chakra.button
                type="button"
                aria-label={`Close ${name}`}
                onClick={() => close(index)}
                cursor="pointer"
                pl={1}
                pr={3}
                color="fg.muted"
                _hover={{ color: "fg.default" }}
                _focusVisible={focusRing}
              >
                <Icon as={FaTimes} boxSize={2.5} aria-hidden />
              </chakra.button>
            )}
          </Flex>
        );
      })}
      <Flex flex="1" />
      {extra}
    </Flex>
  );
}
