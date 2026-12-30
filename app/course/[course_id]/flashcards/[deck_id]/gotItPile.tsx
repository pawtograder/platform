"use client";

import { Card, Text, IconButton, Flex, Box, HStack, Badge, Button, Heading, VStack } from "@chakra-ui/react";
import { useEffect, useId, useState } from "react";
import { FaEye, FaUndo } from "react-icons/fa";
import Markdown from "@/components/ui/markdown";
import {
  DialogActionTrigger,
  DialogBody,
  DialogCloseTrigger,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle
} from "@/components/ui/dialog";
import { Database } from "@/utils/supabase/SupabaseTypes";

// Supabase types
type FlashcardRow = Database["public"]["Tables"]["flashcards"]["Row"];

/**
 * This type defines the props for the GotItPile component.
 * @param gotItCards - Array of flashcards that have been mastered
 * @param onReturnCard - Callback to return a card back to the practice pile
 */
type GotItPileProps = {
  /** Array of flashcards that have been mastered */
  gotItCards: FlashcardRow[];
  /** Callback to return a card back to the practice pile */
  onReturnCard: (cardId: number) => void;
};

/**
 * Component displaying the collection of mastered flashcards with options to review or return them to practice.
 * Shows a grid of card-shaped entries that the user has marked as "Got It". Each entry has a "Review" action that
 * opens a dialog with the card's prompt and answer. Reviewing is read-only: it does not return the card to the
 * active deck, does not call `onReturnCard`, and logs no study interaction.
 * @param gotItCards - Array of flashcards that have been mastered
 * @param onReturnCard - Callback to return a card back to the practice pile
 * @returns A component displaying the collection of mastered flashcards with options to return them to practice.
 */
export default function GotItPile({ gotItCards, onReturnCard }: GotItPileProps) {
  const [reviewCardId, setReviewCardId] = useState<number | null>(null);
  const idPrefix = useId();
  const questionHeadingId = `${idPrefix}-question`;
  const answerHeadingId = `${idPrefix}-answer`;
  // Look the card up by id so the dialog closes on its own if the card leaves the pile.
  const reviewCard = reviewCardId === null ? undefined : gotItCards.find((card) => card.id === reviewCardId);

  // Controlled DialogRoot does not invoke onOpenChange when `open` flips true -> false externally
  // (or when the empty-pile early return runs). Clear reviewCardId so the dialog cannot
  // spontaneously reopen if the same card is mastered again later.
  useEffect(() => {
    if (reviewCardId !== null && !reviewCard) {
      setReviewCardId(null);
    }
  }, [reviewCardId, reviewCard]);

  if (gotItCards.length === 0) {
    return null;
  }

  return (
    <Card.Root variant="outline">
      <DialogRoot
        lazyMount
        open={reviewCard !== undefined}
        onOpenChange={(details) => {
          if (!details.open) setReviewCardId(null);
        }}
        size={{ base: "full", md: "lg" }}
        scrollBehavior="inside"
        placement="center"
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle pr={8}>{reviewCard?.title}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription mb={4} fontSize="sm" color="fg.muted">
              Reviewing a mastered card does not change your progress or your practice pile.
            </DialogDescription>
            <VStack align="stretch" gap={5}>
              <Box as="section" aria-labelledby={questionHeadingId}>
                <Heading as="h3" size="sm" mb={2} id={questionHeadingId}>
                  Question
                </Heading>
                <Box overflowWrap="break-word" wordBreak="break-word">
                  {reviewCard && <Markdown>{reviewCard.prompt}</Markdown>}
                </Box>
              </Box>
              <Box as="section" aria-labelledby={answerHeadingId}>
                <Heading as="h3" size="sm" mb={2} id={answerHeadingId}>
                  Answer
                </Heading>
                <Box overflowWrap="break-word" wordBreak="break-word">
                  {reviewCard && <Markdown>{reviewCard.answer}</Markdown>}
                </Box>
              </Box>
            </VStack>
          </DialogBody>
          <DialogFooter>
            <DialogActionTrigger asChild>
              <Button variant="outline">Close</Button>
            </DialogActionTrigger>
          </DialogFooter>
          <DialogCloseTrigger aria-label="Close review" />
        </DialogContent>
      </DialogRoot>
      <Card.Header>
        <HStack justifyContent="space-between" alignItems="center">
          <Card.Title>Cards You&apos;ve Mastered</Card.Title>
          <Badge variant="subtle" colorPalette="green" fontSize="sm" px={3} py={1} borderRadius="full">
            {gotItCards.length} mastered
          </Badge>
        </HStack>
      </Card.Header>
      <Card.Body>
        <Flex gap={4} flexWrap="wrap">
          {gotItCards.map((card) => (
            <Card.Root
              key={card.id}
              variant="outline"
              size="sm"
              cursor="pointer"
              transition="all 0.3s ease-in-out"
              _hover={{
                shadow: "lg",
                transform: "translateY(-4px) scale(1.02)"
              }}
              _active={{
                transform: "translateY(-1px) scale(1.01)"
              }}
              borderRadius="lg"
              overflow="hidden"
              height="140px"
              width="100px"
              borderWidth="1px"
              position="relative"
              role="group"
              aria-label={card.title}
              onClick={() => setReviewCardId(card.id)}
            >
              {/* Success gradient overlay */}
              <Box
                position="absolute"
                top={0}
                left={0}
                right={0}
                bottom={0}
                opacity={0}
                transition="opacity 0.3s ease-in-out"
                _groupHover={{ opacity: 1 }}
                pointerEvents="none"
              />

              <Card.Body p={3} position="relative" zIndex={1} display="flex" flexDirection="column" height="100%">
                {/* Success indicator */}
                <Box mb={2} display="flex" justifyContent="center" alignItems="center" position="relative">
                  <Box
                    position="absolute"
                    width="32px"
                    height="32px"
                    borderRadius="full"
                    transition="all 0.3s ease-in-out"
                    _groupHover={{
                      transform: "scale(1.1)"
                    }}
                  />
                  <Text fontSize="lg" transition="all 0.3s ease-in-out" position="relative" zIndex={1}>
                    ✓
                  </Text>
                </Box>

                {/* Card title */}
                <Box flex={1} display="flex" alignItems="center" justifyContent="center" mb={2}>
                  <Text
                    fontWeight="medium"
                    fontSize="xs"
                    textAlign="center"
                    lineHeight="1.3"
                    transition="color 0.3s ease-in-out"
                    overflow="hidden"
                    textOverflow="ellipsis"
                    css={{
                      display: "-webkit-box",
                      WebkitLineClamp: 3,
                      WebkitBoxOrient: "vertical"
                    }}
                  >
                    {card.title}
                  </Text>
                </Box>

                {/* Review and return buttons */}
                <HStack justifyContent="center" gap={1}>
                  <IconButton
                    size="xs"
                    variant="outline"
                    onClick={(e) => {
                      e.stopPropagation();
                      setReviewCardId(card.id);
                    }}
                    aria-label={`Review "${card.title}"`}
                    aria-haspopup="dialog"
                    borderRadius="md"
                    transition="all 0.3s ease-in-out"
                  >
                    <FaEye />
                  </IconButton>
                  <IconButton
                    size="xs"
                    variant="outline"
                    onClick={(e) => {
                      e.stopPropagation();
                      onReturnCard(card.id);
                    }}
                    aria-label={`Return "${card.title}" to practice pile`}
                    borderRadius="md"
                    transition="all 0.3s ease-in-out"
                  >
                    <FaUndo />
                  </IconButton>
                </HStack>
              </Card.Body>

              {/* Subtle success accent */}
              <Box
                position="absolute"
                bottom={0}
                left={0}
                right={0}
                height="2px"
                opacity={0.7}
                transition="opacity 0.3s ease-in-out"
                _groupHover={{ opacity: 1 }}
              />
            </Card.Root>
          ))}
        </Flex>
      </Card.Body>
    </Card.Root>
  );
}
