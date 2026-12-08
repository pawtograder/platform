"use client";

import { Box, Flex, HStack, Stack, Text, Heading, Icon, Badge } from "@chakra-ui/react";
import { Button } from "@/components/ui/button";
import { useCapability } from "@/hooks/useClassProfiles";
import { useDelete, useUpdate } from "@refinedev/core";
import { useParams } from "next/navigation";
import { BsPlus, BsPencil, BsTrash, BsEye, BsEyeSlash, BsFileText } from "react-icons/bs";
import { formatDistanceToNow } from "date-fns";
import useModalManager from "@/hooks/useModalManager";
import { PopConfirm } from "@/components/ui/popconfirm";
import { toaster } from "@/components/ui/toaster";
import { getErrorMessage } from "@/lib/errorMessage";
import CreateHelpRequestTemplateModal from "./modals/createHelpRequestTemplateModal";
import EditHelpRequestTemplateModal from "./modals/editHelpRequestTemplateModal";
import { useHelpRequestTemplates } from "@/hooks/useOfficeHoursRealtime";
import type { HelpRequestTemplate } from "@/utils/supabase/DatabaseTypes";
import { useEffect, useMemo } from "react";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

/**
 * Component for managing help request templates.
 * Create / edit / delete follow manage_office_hours (instructor-only before #1010).
 */
export default function HelpRequestTemplateManagement() {
  const errorRole = useStaffErrorRole();
  const { course_id } = useParams();
  const canManageOfficeHours = useCapability("manage_office_hours");

  // Modal management
  const createModal = useModalManager();
  const editModal = useModalManager<HelpRequestTemplate>();
  // Losing the capability closes an open dialog, so it can't submit a write the database refuses.
  const { closeModal: closeCreateModal } = createModal;
  const { closeModal: closeEditModal } = editModal;
  useEffect(() => {
    if (canManageOfficeHours) return;
    closeCreateModal();
    closeEditModal();
  }, [canManageOfficeHours, closeCreateModal, closeEditModal]);

  // Get all templates from realtime data and filter by class_id
  const allTemplates = useHelpRequestTemplates();
  const templates = useMemo(() => {
    return allTemplates.filter((template) => template.class_id === parseInt(course_id as string));
  }, [allTemplates, course_id]);

  const { mutateAsync: updateTemplate } = useUpdate();
  const { mutateAsync: deleteTemplate } = useDelete();

  // refine's success/errorNotification options do nothing here (no notificationProvider), so report
  // the outcome with the toaster directly.
  const handleToggleActive = async (templateId: number, currentState: boolean) => {
    // mutateAsync rather than mutate: with mutate, a second toggle before the first settles replaces
    // the first call's callbacks, so a refusal of the first update would show no toast.
    try {
      await updateTemplate({
        resource: "help_request_templates",
        id: templateId,
        values: {
          is_active: !currentState
        }
      });
      toaster.success({ title: `Template ${!currentState ? "activated" : "deactivated"} successfully` });
    } catch (error) {
      toaster.error({
        title: "Failed to update template status",
        description: getErrorMessage(error, { role: errorRole })
      });
    }
  };

  const handleDeleteTemplate = async (templateId: number) => {
    try {
      await deleteTemplate({ resource: "help_request_templates", id: templateId });
      toaster.success({ title: "Template deleted successfully" });
    } catch (error) {
      toaster.error({
        title: "Failed to delete template",
        description: getErrorMessage(error, { role: errorRole })
      });
    }
  };

  const handleCreateSuccess = () => {
    createModal.closeModal();
    // No need to refetch - realtime data will update automatically
  };

  const handleEditSuccess = () => {
    editModal.closeModal();
    // No need to refetch - realtime data will update automatically
  };

  // Sort templates for display
  const sortedTemplates = useMemo(() => {
    return [...templates].sort((a, b) => {
      // Sort by active status (active first), then category, then name
      if (a.is_active !== b.is_active) {
        return b.is_active ? 1 : -1;
      }
      const categoryCompare = (a.category || "").localeCompare(b.category || "");
      if (categoryCompare !== 0) {
        return categoryCompare;
      }
      return a.name.localeCompare(b.name);
    });
  }, [templates]);

  const activeTemplates = useMemo(() => sortedTemplates.filter((t) => t.is_active), [sortedTemplates]);
  const inactiveTemplates = useMemo(() => sortedTemplates.filter((t) => !t.is_active), [sortedTemplates]);

  // Group templates by category
  const templatesByCategory = useMemo(() => {
    return sortedTemplates.reduce(
      (acc, template) => {
        const category = template.category || "Uncategorized";
        if (!acc[category]) {
          acc[category] = [];
        }
        acc[category].push(template);
        return acc;
      },
      {} as Record<string, HelpRequestTemplate[]>
    );
  }, [sortedTemplates]);

  const getCategoryColor = (category: string) => {
    const colors = ["blue", "green", "purple", "orange", "red", "teal"];
    const index = category.length % colors.length;
    return colors[index];
  };

  const TemplateCard = ({ template }: { template: HelpRequestTemplate }) => (
    <Box p={4} borderWidth="1px" borderRadius="md">
      <Flex justify="space-between" align="flex-start">
        <Box flex="1">
          <Flex align="center" gap={3} mb={2}>
            <Text fontWeight="semibold">{template.name}</Text>
            <Badge colorPalette={getCategoryColor(template.category)} size="sm">
              {template.category}
            </Badge>
            {!template.is_active && (
              <Badge colorPalette="gray" size="sm">
                Inactive
              </Badge>
            )}
            {template.usage_count > 0 && (
              <Badge colorPalette="blue" size="sm">
                Used {template.usage_count} times
              </Badge>
            )}
          </Flex>

          {template.description && (
            <Text mb={2} fontSize="sm">
              {template.description}
            </Text>
          )}

          <Text
            fontSize="sm"
            mb={2}
            css={{
              wordBreak: "break-word",
              display: "-webkit-box",
              WebkitLineClamp: 2,
              WebkitBoxOrient: "vertical",
              overflow: "hidden"
            }}
          >
            {template.template_content}
          </Text>

          <HStack spaceX={4} fontSize="sm">
            <Text>Created {formatDistanceToNow(new Date(template.created_at), { addSuffix: true })}</Text>
          </HStack>
        </Box>

        {canManageOfficeHours && (
          <HStack spaceX={2}>
            <Button size="sm" onClick={() => editModal.openModal(template)}>
              <Icon as={BsPencil} />
              Edit
            </Button>
            <Button
              size="sm"
              colorPalette={template.is_active ? "orange" : "green"}
              onClick={() => handleToggleActive(template.id, template.is_active)}
              title={template.is_active ? "Deactivate template" : "Activate template"}
            >
              <Icon as={template.is_active ? BsEyeSlash : BsEye} />
              {template.is_active ? "Deactivate" : "Activate"}
            </Button>
            <PopConfirm
              triggerLabel="Delete template"
              trigger={
                <Button size="sm" colorPalette="red">
                  <Icon as={BsTrash} />
                  Delete
                </Button>
              }
              confirmHeader="Delete Template"
              confirmText={`Are you sure you want to delete the template "${template.name}"? This action cannot be undone.`}
              onConfirm={async () => await handleDeleteTemplate(template.id)}
            />
          </HStack>
        )}
      </Flex>
    </Box>
  );

  return (
    <Box>
      <Flex justify="space-between" align="center" mb={6}>
        <Heading size="lg">Help Request Templates</Heading>
        {canManageOfficeHours && (
          <Button onClick={() => createModal.openModal()}>
            <Icon as={BsPlus} />
            Create New Template
          </Button>
        )}
      </Flex>

      {templates.length === 0 ? (
        <Box textAlign="center" py={8}>
          <Icon as={BsFileText} boxSize={12} mb={4} />
          <Text mb={4}>No help request templates have been created yet.</Text>
          {canManageOfficeHours && (
            <Button onClick={() => createModal.openModal()}>
              <Icon as={BsPlus} />
              Create Your First Template
            </Button>
          )}
        </Box>
      ) : (
        <Stack spaceY={6}>
          {/* Active Templates */}
          <Box>
            <Heading size="md" mb={4}>
              Active Templates ({activeTemplates.length})
            </Heading>
            {activeTemplates.length === 0 ? (
              <Box textAlign="center" py={6} borderWidth="1px" borderRadius="md">
                <Text>No active templates available.</Text>
              </Box>
            ) : (
              <Stack spaceY={3}>
                {Object.entries(templatesByCategory)
                  .filter(([, templates]) => templates.some((t) => t.is_active))
                  .map(([category, categoryTemplates]) => (
                    <Box key={category}>
                      <Text fontWeight="medium" mb={2}>
                        {category}
                      </Text>
                      <Stack spaceY={3} ml={4}>
                        {categoryTemplates
                          .filter((t) => t.is_active)
                          .map((template) => (
                            <TemplateCard key={template.id} template={template} />
                          ))}
                      </Stack>
                    </Box>
                  ))}
              </Stack>
            )}
          </Box>

          {/* Inactive Templates */}
          {inactiveTemplates.length > 0 && (
            <Box>
              <Heading size="md" mb={4}>
                Inactive Templates ({inactiveTemplates.length})
              </Heading>
              <Stack spaceY={3}>
                {inactiveTemplates.map((template) => (
                  <TemplateCard key={template.id} template={template} />
                ))}
              </Stack>
            </Box>
          )}
        </Stack>
      )}

      {/* Modals */}
      <CreateHelpRequestTemplateModal
        isOpen={createModal.isOpen && canManageOfficeHours}
        onClose={createModal.closeModal}
        onSuccess={handleCreateSuccess}
      />

      <EditHelpRequestTemplateModal
        isOpen={editModal.isOpen && canManageOfficeHours}
        onClose={editModal.closeModal}
        onSuccess={handleEditSuccess}
        template={editModal.modalData}
      />
    </Box>
  );
}
