"use client";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { toDateTimeLocalValue } from "@/lib/utils";
import { Assignment } from "@/utils/supabase/DatabaseTypes";
import { Box, Checkbox, Collapsible, Flex, Heading, HStack, Icon, Input, Text, VisuallyHidden } from "@chakra-ui/react";
import { UseFormReturnType } from "@refinedev/react-hook-form";
import { useId, type ElementType, type ReactNode } from "react";
import { Controller, type FieldPath, type RegisterOptions } from "react-hook-form";
import { LuCheck } from "react-icons/lu";

export type AssignmentUseForm = UseFormReturnType<Assignment>;
type FieldName = FieldPath<Assignment> | "eval_config" | "deadline_offset" | "allow_early" | "self_review_release_at";

/** A titled card on the assignment form. */
export function FormSection({
  title,
  description,
  aside,
  children
}: {
  title: string;
  description?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <Box as="section" aria-labelledby={headingId} borderWidth="1px" borderColor="border" bg="bg.panel" p={5}>
      <Flex justify="space-between" align="flex-start" gap={3} mb={4} wrap="wrap">
        <Box>
          <Heading as="h3" id={headingId} fontSize="md" fontWeight="semibold" lineHeight="1.5rem">
            {title}
          </Heading>
          {description && (
            <Text fontSize="sm" color="fg.muted">
              {description}
            </Text>
          )}
        </Box>
        {aside}
      </Flex>
      {children}
    </Box>
  );
}

/** A `datetime-local` input that shows and edits its value in the course time zone. */
export function DateTimeField({
  form,
  name,
  label,
  helperText,
  required,
  min,
  rules,
  timezone
}: {
  form: AssignmentUseForm;
  name: FieldName;
  label: string;
  helperText?: ReactNode;
  required?: boolean;
  min?: string;
  rules?: RegisterOptions;
  timezone: string;
}) {
  return (
    <Controller
      name={name as FieldPath<Assignment>}
      control={form.control}
      rules={rules as never}
      render={({ field, fieldState }) => (
        <Field
          label={label}
          optionalText={required ? undefined : <OptionalMark />}
          helperText={helperText}
          errorText={fieldState.error?.message}
          invalid={!!fieldState.error}
          required={required}
        >
          <Input
            type="datetime-local"
            name={field.name}
            min={min}
            value={toDateTimeLocalValue(field.value as string | null | undefined, timezone) || ""}
            onChange={(e) => field.onChange(e.target.value || null)}
            onBlur={field.onBlur}
          />
        </Field>
      )}
    />
  );
}

export function OptionalMark() {
  return (
    <Text as="span" fontSize="xs" fontWeight="normal" color="fg.muted" ms={1}>
      Optional
    </Text>
  );
}

/** A checkbox bound to a boolean column. `shownChecked` overrides what is displayed, not what is stored. */
export function CheckboxField({
  form,
  name,
  label,
  helperText,
  disabled,
  shownChecked
}: {
  form: AssignmentUseForm;
  name: FieldName;
  label: string;
  helperText?: ReactNode;
  disabled?: boolean;
  shownChecked?: (value: unknown) => boolean;
}) {
  return (
    <Controller
      name={name as FieldPath<Assignment>}
      control={form.control}
      render={({ field }) => (
        <Field helperText={helperText} disabled={disabled}>
          <Checkbox.Root
            name={field.name}
            checked={shownChecked ? shownChecked(field.value) : field.value === true}
            disabled={disabled}
            onCheckedChange={(e) => field.onChange(!!e.checked)}
          >
            <Checkbox.HiddenInput onBlur={field.onBlur} />
            <Checkbox.Control>
              <LuCheck />
            </Checkbox.Control>
            <Checkbox.Label>{label}</Checkbox.Label>
          </Checkbox.Root>
        </Field>
      )}
    />
  );
}

/**
 * A setting shown as one line that opens in place. The contents stay mounted while closed, so
 * react-hook-form still validates them; the form opens a row that has an error.
 */
export function SettingsRow({
  icon,
  title,
  summary,
  open,
  onOpenChange,
  children
}: {
  icon: ElementType;
  title: string;
  summary: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Collapsible.Root
      open={open}
      onOpenChange={(e) => onOpenChange(e.open)}
      borderTopWidth="1px"
      borderColor="border"
      role="group"
      aria-label={title}
    >
      <Flex align="center" gap={3} px={5} py={3} wrap={{ base: "wrap", md: "nowrap" }}>
        <HStack gap={2.5} w={{ base: "auto", md: "44" }} flexShrink={0}>
          <Icon as={icon} boxSize={4} color="fg.muted" aria-hidden="true" />
          <Text fontWeight="medium">{title}</Text>
        </HStack>
        <Text
          fontSize="sm"
          color="fg.muted"
          flex="1"
          minW={0}
          order={{ base: 3, md: 0 }}
          flexBasis={{ base: "100%", md: 0 }}
        >
          {summary}
        </Text>
        <Collapsible.Trigger asChild>
          <Button type="button" variant="outline" size="xs" ms="auto">
            {open ? "Close" : "Change"} <VisuallyHidden>{title}</VisuallyHidden>
          </Button>
        </Collapsible.Trigger>
      </Flex>
      <Collapsible.Content>
        <Box px={5} pt={2} pb={5}>
          {children}
        </Box>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
