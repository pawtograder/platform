import { LoadingRegion } from "@/components/ui/loading-region";
import { PageContainer } from "@/components/ui/page-container";
import { Box, Heading, SimpleGrid, Skeleton, Text, VStack } from "@chakra-ui/react";
import { Suspense } from "react";
import { FlashcardsDecksBody } from "./FlashcardsDecksBody";

function FlashcardsDecksFallback() {
  return (
    <LoadingRegion label="Loading flashcard decks…">
      <SimpleGrid columns={{ base: 1, sm: 2, md: 3 }} gap={6} py={2}>
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} height="140px" borderRadius="md" />
        ))}
      </SimpleGrid>
    </LoadingRegion>
  );
}

type FlashcardsPageProps = {
  params: Promise<{ course_id: string }>;
};

export default async function FlashcardsPage({ params }: FlashcardsPageProps) {
  const { course_id } = await params;

  return (
    <PageContainer py={8}>
      <VStack align="stretch" gap={8}>
        <Box textAlign="center" mb={4}>
          <Heading as="h1" size="2xl" mb={4}>
            Flashcard Decks
          </Heading>
          <Text fontSize="lg" mx="auto">
            Practice and reinforce your learning with interactive flashcard decks
          </Text>
        </Box>
        <Suspense fallback={<FlashcardsDecksFallback />}>
          <FlashcardsDecksBody course_id={course_id} />
        </Suspense>
      </VStack>
    </PageContainer>
  );
}
