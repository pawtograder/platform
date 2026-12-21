import { Container, Heading, Text } from "@chakra-ui/react";
import { createClient } from "@/utils/supabase/server";
import { ReportTaint } from "@/components/bugReport/ReportTaint";
import SurveyResponsesView from "./SurveyResponsesView";

type SurveyResponsesPageProps = {
  params: Promise<{ course_id: string; survey_id: string }>;
};

export default async function SurveyResponsesPage({ params }: SurveyResponsesPageProps) {
  const { course_id, survey_id } = await params;
  const supabase = await createClient();

  // Fetch class data for timezone, and the course flags for the bug-report taint block
  const { data: classData } = await supabase
    .from("classes")
    .select("time_zone, features")
    .eq("id", Number(course_id))
    .single();
  const timezone = classData?.time_zone || "America/New_York";

  // Fetch survey data to get title, status, version, JSON, due_date, and assignment mode (latest version)
  const { data: survey, error: surveyError } = await supabase
    .from("surveys")
    .select("id, title, status, version, json, due_date, assigned_to_all, analytics_config, series_id")
    .eq("survey_id", survey_id)
    .eq("class_id", Number(course_id))
    .is("deleted_at", null)
    .order("version", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .single();

  if (surveyError) {
    console.error("Error fetching survey:", surveyError);
    console.error("Survey ID from params:", survey_id);
    console.error("Course ID:", course_id);
    return (
      <Container py={8} maxW="1200px" my={2}>
        <Heading size="xl" mb={4}>
          Survey Responses
        </Heading>
        <Text>Error loading survey details.</Text>
        <Text fontSize="sm" color="red.500" mt={2}>
          Error: {surveyError.message}
        </Text>
      </Container>
    );
  }

  if (!survey) {
    return (
      <Container py={8} maxW="1200px" my={2}>
        <Heading size="xl" mb={4}>
          Survey Responses
        </Heading>
        <Text>Survey not found or deleted.</Text>
      </Container>
    );
  }

  // Fetch responses for this survey row, matching useSurveyResponses(survey.id) and SurveyAnalytics.
  // Join with profiles to get student names.
  // profile_id is a foreign key to profiles(id), so we use the foreign key constraint name
  const { data: responses, error: responsesError } = await supabase
    .from("survey_responses")
    .select(
      `
      *,
      profiles:profiles!survey_responses_profile_id_fkey (
        id,
        name
      )
    `
    )
    .eq("survey_id", survey.id)
    .eq("is_submitted", true)
    .is("deleted_at", null);

  if (responsesError) {
    console.error("Error fetching responses:", responsesError);
    console.error("Survey ID used for query:", survey.id);
    console.error("Course ID:", course_id);
    return (
      <Container py={8} maxW="1200px" my={2}>
        <Heading size="xl" mb={4}>
          Survey Responses
        </Heading>
        <Text>Error loading survey responses.</Text>
        <Text fontSize="sm" color="red.500" mt={2}>
          Error: {responsesError.message}
        </Text>
      </Container>
    );
  }

  // Calculate the correct total students based on assignment mode
  let assignedStudentCount = 0;

  if (survey.assigned_to_all) {
    // Survey is assigned to all students - count all students in the course
    const { count } = await supabase
      .from("user_roles")
      .select("*", { count: "exact", head: true })
      .eq("class_id", Number(course_id))
      .eq("role", "student")
      .eq("disabled", false);

    assignedStudentCount = count || 0;
  } else {
    // Survey is assigned to specific students - count assignments
    const { count } = await supabase
      .from("survey_assignments")
      .select("*", { count: "exact", head: true })
      .eq("survey_id", survey.id);

    assignedStudentCount = count || 0;
  }

  // Pass data to the client component. The responders' names are rendered from server-fetched
  // rows that no TableController sees, so the taint block hands them to the bug-report recorder.
  return (
    <>
      <ReportTaint
        pattern="/course/[course_id]/manage/surveys/[survey_id]/responses"
        features={classData?.features as { name: string; enabled: boolean }[] | null | undefined}
        values={{ name: (responses ?? []).map((r) => r.profiles?.name) }}
      />
      <SurveyResponsesView
        courseId={course_id}
        surveyId={survey_id}
        surveyDbId={survey.id}
        surveyTitle={survey.title}
        surveyVersion={survey.version ?? 1}
        surveyStatus={survey.status}
        surveyJson={survey.json}
        surveyDueDate={survey.due_date}
        initialResponses={responses || []}
        totalStudents={assignedStudentCount}
        timezone={timezone}
        analyticsConfig={
          (survey as { analytics_config?: import("@/types/survey-analytics").SurveyAnalyticsConfig | null })
            .analytics_config ?? null
        }
        seriesId={(survey as { series_id?: string | null }).series_id ?? undefined}
      />
    </>
  );
}
