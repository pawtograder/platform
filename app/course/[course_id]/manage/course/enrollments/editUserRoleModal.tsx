"use client";

import { useCourseController, useUserRolesWithProfiles } from "@/hooks/useCourseController";
import { useTableControllerTableValues } from "@/lib/TableController";
import { roleDisplayName } from "@/lib/classRoles";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { Heading, VStack, NativeSelect, HStack, Link, Text } from "@chakra-ui/react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { useForm } from "react-hook-form";
import { useCallback, useEffect } from "react";
import { toaster } from "@/components/ui/toaster";
import { useUpdate, useInvalidate } from "@refinedev/core";

type UserRole = Database["public"]["Tables"]["user_roles"]["Row"]["role"];

interface UserRoleFormData {
  role: UserRole;
}

interface EditUserRoleModalProps {
  userRoleId: string;
  currentRole: UserRole;
  userName: string | null | undefined;
  onClose: () => void;
}

const availableRoles: UserRole[] = ["student", "grader", "instructor"];

export default function EditUserRoleModal({ userRoleId, currentRole, userName, onClose }: EditUserRoleModalProps) {
  const controller = useCourseController();
  const roles = useTableControllerTableValues(controller.classRoles);
  const enrollments = useUserRolesWithProfiles();
  const enrollment = enrollments.find((row) => row.id === Number(userRoleId));
  const staffRole = roles.find((role) => role.id === enrollment?.class_role_id);
  const currentRoleName = currentRole === "grader" ? (staffRole ? roleDisplayName(staffRole) : "Grader") : currentRole;
  const invalidate = useInvalidate();
  const { mutate, isLoading } = useUpdate();

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors }
  } = useForm<UserRoleFormData>({
    defaultValues: {
      role: currentRole
    }
  });

  useEffect(() => {
    reset({ role: currentRole });
  }, [currentRole, reset]);

  const onSubmit = useCallback(
    async (values: UserRoleFormData) => {
      if (!userRoleId) {
        toaster.create({
          title: "Submission Error",
          description: "Missing user role ID.",
          type: "error"
        });
        return;
      }

      mutate(
        {
          resource: "user_roles",
          id: userRoleId,
          values: {
            role: values.role
          }
        },
        {
          onSuccess: () => {
            toaster.create({
              title: "Role Updated",
              description: `${userName || "User"}'s role has been successfully updated to ${values.role}.`,
              type: "success"
            });
            invalidate({
              resource: "user_roles",
              invalidates: ["list"] // To refresh the table
            });
            onClose();
          },
          onError: (error) => {
            toaster.create({
              title: "Update Error",
              description: `Failed to update role: ${error.message}`,
              type: "error"
            });
          }
        }
      );
    },
    [userRoleId, userName, mutate, invalidate, onClose]
  );

  return (
    <>
      <Heading size="md" mb={4} textAlign="start">
        Edit Role for: {userName || "User"}
      </Heading>
      <Text fontSize="sm" color="fg.muted" mb={6}>
        Current role: {currentRoleName}
      </Text>

      <form onSubmit={handleSubmit(onSubmit)}>
        <VStack gap={4} align="stretch">
          <Field
            label="New Role"
            errorText={errors.role?.message?.toString()}
            invalid={!!errors.role}
            required
            helperText={
              <>
                Custom grader capabilities are managed in Course Settings → Staff &amp; Roles.{" "}
                <Link
                  href="https://docs.pawtograder.com/staff/staff-roles"
                  target="_blank"
                  rel="noopener noreferrer"
                  color="fg.info"
                  textDecoration="underline"
                >
                  Learn about custom staff roles
                </Link>
              </>
            }
          >
            <NativeSelect.Root id="role" disabled={currentRole === "instructor"}>
              <NativeSelect.Field
                {...register("role", {
                  required: "Role is required."
                })}
              >
                {availableRoles.map((roleOption) => (
                  <option key={roleOption} value={roleOption}>
                    {roleOption.charAt(0).toUpperCase() + roleOption.slice(1)}
                  </option>
                ))}
              </NativeSelect.Field>
            </NativeSelect.Root>
          </Field>

          <HStack gap={3} mt={3} justify="flex-end">
            <Button variant="outline" onClick={onClose} disabled={isLoading} colorPalette="red">
              Cancel
            </Button>
            <Button colorPalette="green" loading={isLoading} type="submit">
              Update Role
            </Button>
          </HStack>
        </VStack>
      </form>
    </>
  );
}
