"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Button,
  Flex,
  HStack,
  IconButton,
  Text,
  Heading,
  Input,
  Separator,
  Badge,
  Span,
  Accordion,
  Textarea,
  Switch,
  Stack,
  Field,
  VisuallyHidden
} from "@chakra-ui/react";
import { Tooltip } from "@/components/ui/tooltip";
import { LuChevronUp, LuChevronDown, LuTrash2 } from "react-icons/lu";

import type { BuilderSurvey, BuilderElement, ElementType } from "./SurveyBuilderDataTypes";
import { PASSTHROUGH_TYPE, passthroughSourceType } from "./SurveyBuilderDataTypes";
import { makeEmptySurvey, nextChoiceValue } from "./factories";
import { toJSON, fromJSON, fromJSONString, toJSONString } from "./serde";

import {
  addPage as addPageOp,
  renamePage as renamePageOp,
  removePage as removePageOp,
  movePage as movePageOp,
  addElementToPage as addElementToPageOp,
  updateElement as updateElementOp,
  removeElement as removeElementOp,
  moveElement as moveElementOp,
  updateElementPatch as updateElementPatchOp
} from "./helpers";

/** Normalize any JSON-ish input (string or object) to a stable string for comparisons. */
const normalizeJSON = (raw?: unknown) => {
  if (raw == null) return "";
  if (typeof raw === "string") {
    try {
      const obj = JSON.parse(raw);
      return JSON.stringify(obj);
    } catch {
      return raw.trim();
    }
  }
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
};

/**
 * The first `question_N` the survey doesn't mention yet. Numbering per page, as this used to,
 * gave the first question of every page the name `question_1`, and those questions then shared
 * one answer (#1005). It searches the whole definition rather than the rows' names, so a question
 * inside a panel or a valueName is avoided too, and an occasional number skipped costs nothing.
 */
const nextQuestionName = (survey: BuilderSurvey) => {
  const definition = JSON.stringify(toJSON(survey));
  let n = survey.pages.reduce((sum, p) => sum + p.elements.length, 0) + 1;
  while (definition.includes(`question_${n}`)) n += 1;
  return `question_${n}`;
};

/**
 * "Question name" fields that repeat one another, for a warning while the instructor types. This
 * compares only the rows the builder can rename, by what is in the field. What publishing refuses
 * is decided in one place, the trigger `surveys_reject_duplicate_question_names`, which applies
 * SurveyJS's rules for answer keys. Don't copy those rules here.
 */
const findRepeatedNames = (survey: BuilderSurvey) => {
  const rows = new Map<string, { id: string; where: string }[]>();
  survey.pages.forEach((page, pageIdx) =>
    page.elements.forEach((el, elIdx) => {
      const name = (el.name ?? "").trim();
      if (!name || el.type === PASSTHROUGH_TYPE) return;
      rows.set(name, [...(rows.get(name) ?? []), { id: el.id, where: `page ${pageIdx + 1}, question ${elIdx + 1}` }]);
    })
  );
  return [...rows]
    .filter(([, used]) => used.length > 1)
    .map(([name, used]) => ({
      ids: used.map((row) => row.id),
      message: `"${name}" is used by ${used.map((row) => row.where).join(" and ")}.`
    }));
};

const isPlainEmptyObject = (v: unknown) =>
  typeof v === "object" && v != null && Object.keys(v as Record<string, unknown>).length === 0;

const safeFromJSON = (raw?: unknown): BuilderSurvey => {
  // choose a source
  if (raw == null || (typeof raw === "object" && isPlainEmptyObject(raw))) {
    return makeEmptySurvey(); // or seed with your MOCK_JSON if you prefer
  }

  if (typeof raw === "string") {
    const s = raw.trim();
    return s.length === 0 ? makeEmptySurvey() : fromJSONString(s);
  }

  return fromJSON(raw);
};

type Props = {
  value?: string; // JSON string
  onChange: (json: string) => void;
  initialJson?: string;
};

const SurveyBuilder = ({ value, onChange, initialJson }: Props) => {
  // Object-form source of truth
  const [survey, setSurvey] = useState<BuilderSurvey>(() => safeFromJSON(value ?? initialJson));

  const [pageIdx, setPageIdx] = useState(0);

  // For the page title input (to avoid reserializing while typing)
  const [pageNameDraft, setPageNameDraft] = useState<string>("");

  // Accordion open ids for the current page (open by default)
  const currentPage = survey.pages[pageIdx];
  const allIdsOnPage = useMemo(() => currentPage?.elements?.map((el) => el.id) ?? [], [currentPage]);
  const [openItems, setOpenItems] = useState<string[]>(allIdsOnPage);

  const lastEmittedJSONRef = useRef<string>(normalizeJSON(toJSON(survey)));
  const lastAcceptedPropJSONRef = useRef<string>(normalizeJSON(value ?? initialJson ?? ""));
  const actionControlRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingMoveFocusRef = useRef<{
    kind: "element" | "page";
    id: string;
    direction: -1 | 1;
  } | null>(null);

  const setActionControlRef = (key: string) => (node: HTMLButtonElement | null) => {
    if (node) {
      actionControlRefs.current.set(key, node);
    } else {
      actionControlRefs.current.delete(key);
    }
  };

  // Sync page title draft when changing pages/survey
  useEffect(() => {
    setPageNameDraft(survey.pages[pageIdx]?.name ?? `page${pageIdx + 1}`);
  }, [pageIdx, survey.pages]);

  // Only accept parent updates if they differ from what we just emitted
  useEffect(() => {
    const incoming = normalizeJSON(value ?? "");
    if (!incoming) return;
    if (incoming === lastEmittedJSONRef.current) return;
    if (incoming !== lastAcceptedPropJSONRef.current) {
      const next = safeFromJSON(value);
      setSurvey(next);
      setPageIdx(0);
      lastAcceptedPropJSONRef.current = incoming;
    }
  }, [value]);

  // Serialize upward whenever local object state changes
  useEffect(() => {
    const json = toJSONString(survey, 2);
    lastEmittedJSONRef.current = normalizeJSON(json);
    onChange(json);
  }, [survey, onChange]);

  const repeatedNames = useMemo(() => findRepeatedNames(survey), [survey]);
  const repeatByRow = useMemo(
    () => new Map(repeatedNames.flatMap((repeat) => repeat.ids.map((id) => [id, repeat] as const))),
    [repeatedNames]
  );

  // Open all accordions by default on page switch
  useEffect(() => {
    setOpenItems(allIdsOnPage);
  }, [allIdsOnPage, pageIdx]);

  // Keep focus on an enabled control of the moved page/question after reordering,
  // especially when the clicked Move button becomes disabled at the top/bottom boundary.
  useEffect(() => {
    const pending = pendingMoveFocusRef.current;
    if (!pending) return;
    pendingMoveFocusRef.current = null;

    const primaryDir = pending.direction === -1 ? "up" : "down";
    const oppositeDir = pending.direction === -1 ? "down" : "up";
    const fallbackSuffix = pending.kind === "element" ? "trigger" : "select";

    const candidateKeys = [
      `${pending.kind}:${pending.id}:${primaryDir}`,
      `${pending.kind}:${pending.id}:${oppositeDir}`,
      `${pending.kind}:${pending.id}:${fallbackSuffix}`
    ];

    for (const key of candidateKeys) {
      const target = actionControlRefs.current.get(key);
      if (target && !target.disabled && target.isConnected) {
        target.focus();
        break;
      }
    }
  }, [survey]);

  // Safely typed elements list for rendering
  const elements: BuilderElement[] = Array.isArray(currentPage?.elements)
    ? (currentPage!.elements as BuilderElement[])
    : [];

  /* ========= Page ops (via helpers) ========= */

  function addPage() {
    setSurvey((prev) => {
      const next = addPageOp(prev, undefined, false);
      setPageIdx(next.pages.length - 1);
      return next;
    });
  }

  function commitRenamePageById(pageId: string, raw: string) {
    const nextName = (raw ?? "").trim() || `page${pageIdx + 1}`;
    setSurvey((prev) => renamePageOp(prev, pageId, nextName));
  }

  function handlePageNameKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      if (currentPage) commitRenamePageById(currentPage.id, pageNameDraft);
      (e.currentTarget as HTMLInputElement).blur();
    }
  }

  function movePageById(pageId: string, dir: -1 | 1) {
    const from = survey.pages.findIndex((p) => p.id === pageId);
    if (from < 0 || from + dir < 0 || from + dir >= survey.pages.length) return;
    pendingMoveFocusRef.current = { kind: "page", id: pageId, direction: dir };
    setSurvey((prev) => {
      const next = movePageOp(prev, pageId, dir);
      const newIdx = next.pages.findIndex((p) => p.id === pageId);
      if (newIdx >= 0) setPageIdx(newIdx);
      return next;
    });
  }

  function movePageUpById(pageId: string) {
    movePageById(pageId, -1);
  }

  function movePageDownById(pageId: string) {
    movePageById(pageId, +1);
  }

  function deletePageById(pageId: string) {
    setSurvey((prev) => {
      const idx = prev.pages.findIndex((p) => p.id === pageId);
      const next = removePageOp(prev, pageId);
      const fallbackIdx = Math.min(Math.max(0, idx - 1), Math.max(0, next.pages.length - 1));
      setPageIdx(fallbackIdx);
      return next;
    });
  }

  /* ========= Element ops (via helpers) ========= */

  const currentPageId = currentPage?.id;

  function addElementToCurrentPage(type: ElementType) {
    if (!currentPageId) return;
    setSurvey((prev) => {
      const nameHint = nextQuestionName(prev);
      const next = addElementToPageOp(prev, currentPageId, type, nameHint);
      const page = next.pages.find((p) => p.id === currentPageId)!;
      const added = page.elements.at(-1);
      if (added) {
        setOpenItems((ids) => Array.from(new Set([...ids, added.id])));
        const safeName = nameHint;
        const withName = updateElementOp(next, currentPageId, added.id, "name", safeName);
        const withTitle = updateElementOp(withName, currentPageId, added.id, "title", safeName);
        return withTitle;
      }
      return next;
    });
  }

  function updateElementField(
    elId: string,
    key: keyof BuilderElement,
    value: string | boolean | Record<string, unknown> | Record<string, unknown>[] | undefined
  ) {
    if (!currentPageId) return;
    setSurvey((prev) => updateElementOp(prev, currentPageId, elId, key, value));
  }

  function updateElementFields(elId: string, patch: Partial<BuilderElement>) {
    if (!currentPageId) return;
    setSurvey((prev) => updateElementPatchOp(prev, currentPageId, elId, patch));
  }

  function moveElementById(elId: string, dir: -1 | 1) {
    if (!currentPageId) return;
    const from = elements.findIndex((el) => el.id === elId);
    if (from < 0 || from + dir < 0 || from + dir >= elements.length) return;
    pendingMoveFocusRef.current = { kind: "element", id: elId, direction: dir };
    setSurvey((prev) => moveElementOp(prev, currentPageId, elId, dir));
  }

  function deleteElementById(elId: string) {
    if (!currentPageId) return;
    setSurvey((prev) => removeElementOp(prev, currentPageId, elId));
  }

  function updateQuestionName(elId: string, value: string) {
    if (!currentPageId) return;
    setSurvey((prev) => {
      const afterName = updateElementOp(prev, currentPageId, elId, "name" as keyof BuilderElement, value);
      const afterTitle = updateElementOp(afterName, currentPageId, elId, "title" as keyof BuilderElement, value);
      return afterTitle;
    });
  }

  // Type label for each element type
  const typeLabel = (t: BuilderElement["type"]) =>
    t === "text"
      ? "Short Text"
      : t === "comment"
        ? "Long Text"
        : t === "radiogroup"
          ? "Single Choice"
          : t === "checkbox"
            ? "Checkboxes"
            : t === "boolean"
              ? "Yes / No"
              : t === "rating"
                ? "Rating"
                : t;

  /**
   * Label for a question the builder has no editor for. Shows the real SurveyJS type so
   * the instructor can find it in the JSON editor.
   */
  const elementLabel = (el: BuilderElement) =>
    el.type === PASSTHROUGH_TYPE ? passthroughSourceType(el) : typeLabel(el.type);

  return (
    <Flex height="100vh">
      {/* Left rail: pages */}
      <Box width="300px" overflow="auto" height="100%" borderRight="1px solid" borderColor="gray.200" p="4">
        <Flex direction="column" gap="6">
          <Heading size="md">Pages</Heading>
          <Flex direction="column" gap="2">
            {survey.pages.map((p, idx) => {
              const isActive = idx === pageIdx;
              const atTop = idx === 0;
              const atBottom = idx === survey.pages.length - 1;
              return (
                <Flex
                  key={p.id}
                  align="center"
                  justify="space-between"
                  borderWidth={isActive ? "2px" : "1px"}
                  borderColor={isActive ? "blue.400" : "gray.200"}
                  borderRadius="md"
                  px="2"
                  py="1"
                  gap="2"
                >
                  <Text textStyle="xs" fontWeight="bold">
                    {idx + 1}.
                  </Text>
                  <Button
                    ref={setActionControlRef(`page:${p.id}:select`)}
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setPageIdx(idx)}
                    flex="1"
                    justifyContent="flex-start"
                  >
                    <Text lineClamp={1}>{p.name || `Page ${idx + 1}`}</Text>
                  </Button>
                  <HStack gap="1">
                    <Tooltip content="Move up">
                      <IconButton
                        ref={setActionControlRef(`page:${p.id}:up`)}
                        type="button"
                        aria-label={`Move ${p.name || `Page ${idx + 1}`} up`}
                        size="xs"
                        variant="ghost"
                        onClick={() => movePageUpById(p.id)}
                        disabled={atTop}
                      >
                        <LuChevronUp />
                      </IconButton>
                    </Tooltip>
                    <Tooltip content="Move down">
                      <IconButton
                        ref={setActionControlRef(`page:${p.id}:down`)}
                        type="button"
                        aria-label={`Move ${p.name || `Page ${idx + 1}`} down`}
                        size="xs"
                        variant="ghost"
                        onClick={() => movePageDownById(p.id)}
                        disabled={atBottom}
                      >
                        <LuChevronDown />
                      </IconButton>
                    </Tooltip>
                    <Tooltip content={survey.pages.length <= 1 ? "Cannot delete last page" : "Delete page"}>
                      <IconButton
                        type="button"
                        aria-label={`Delete ${p.name || `Page ${idx + 1}`}`}
                        size="xs"
                        variant="ghost"
                        onClick={() => deletePageById(p.id)}
                      >
                        <LuTrash2 />
                      </IconButton>
                    </Tooltip>
                  </HStack>
                </Flex>
              );
            })}
          </Flex>

          <Button type="button" onClick={addPage}>
            Add Page
          </Button>
        </Flex>
      </Box>

      {/* Main area (page header + editor box) */}
      <Box flex="1" overflow="auto" height="100%" p="4">
        {/* Header */}
        <Flex direction="column" gap="1" mb="4">
          <Text fontSize="xl" fontWeight="semibold">
            {currentPage?.name ?? ""}
          </Text>
          <Text fontSize="sm" color="gray.500">
            Page {pageIdx + 1} of {survey.pages.length}
          </Text>
        </Flex>

        {/* Always mounted, so screen readers announce a repeated name when it appears. */}
        <Box role="status" aria-live="polite" aria-atomic="true">
          {repeatedNames.length > 0 && (
            <Box
              mb="4"
              p="3"
              borderWidth="1px"
              borderColor="border.error"
              bg="bg.error"
              color="fg.error"
              rounded="md"
              data-testid="survey-builder-duplicate-names"
            >
              <Text fontWeight="semibold">Two questions share a name</Text>
              {repeatedNames.map((repeat) => (
                <Text key={repeat.ids[0]} fontSize="sm">
                  {repeat.message}
                </Text>
              ))}
              <Text fontSize="sm" mt="1">
                Answers are saved under the name, so each question needs its own. A survey with repeats can&apos;t be
                published.
              </Text>
            </Box>
          )}
        </Box>

        {/* Page editor box */}
        {currentPage && (
          <Flex direction="column" borderWidth="1px" borderRadius="md" p="3" gap="3" overflow="hidden">
            {/* Top: page name input */}
            <Field.Root>
              <Field.Label fontSize="sm" color="gray.600" mb="1">
                Page name
              </Field.Label>
              <Input
                size="sm"
                value={pageNameDraft}
                onChange={(e) => setPageNameDraft(e.target.value)}
                onBlur={() => commitRenamePageById(currentPage.id, pageNameDraft)}
                onKeyDown={handlePageNameKeyDown}
                placeholder={`page${pageIdx + 1}`}
              />
            </Field.Root>

            <Separator />

            {/* Center: elements (all types) */}
            {elements.length > 0 && (
              <Box flex="1" overflow="auto" p="1">
                <Accordion.Root multiple collapsible value={openItems} onValueChange={(e) => setOpenItems(e.value)}>
                  {elements.map((el, idxEl) => {
                    const atTop = idxEl === 0;
                    const atBottom = idxEl === elements.length - 1;
                    const label = elementLabel(el);
                    const repeat = repeatByRow.get(el.id);
                    const questionNumber = idxEl + 1;
                    const questionHeading = el.title?.trim() || `${label} Question`;

                    return (
                      <Accordion.Item key={el.id} value={el.id}>
                        <Flex align="center" gap="1">
                          <Accordion.ItemTrigger
                            ref={setActionControlRef(`element:${el.id}:trigger`)}
                            flex="1"
                            minW="0"
                          >
                            <Span flex="1" textAlign="left">
                              {questionHeading}
                            </Span>
                            {repeat && (
                              <Badge colorPalette="red" variant="solid" mr="2">
                                Duplicate name
                              </Badge>
                            )}
                            <Badge variant="subtle" mr="2">
                              {label}
                            </Badge>
                            <Accordion.ItemIndicator />
                          </Accordion.ItemTrigger>

                          <HStack gap="1" flexShrink={0}>
                            <Tooltip content="Move up">
                              <IconButton
                                ref={setActionControlRef(`element:${el.id}:up`)}
                                type="button"
                                aria-label={`Move question ${questionNumber} (${questionHeading}) up`}
                                size="xs"
                                variant="ghost"
                                disabled={atTop}
                                onClick={() => moveElementById(el.id, -1)}
                              >
                                <LuChevronUp />
                              </IconButton>
                            </Tooltip>

                            <Tooltip content="Move down">
                              <IconButton
                                ref={setActionControlRef(`element:${el.id}:down`)}
                                type="button"
                                aria-label={`Move question ${questionNumber} (${questionHeading}) down`}
                                size="xs"
                                variant="ghost"
                                disabled={atBottom}
                                onClick={() => moveElementById(el.id, +1)}
                              >
                                <LuChevronDown />
                              </IconButton>
                            </Tooltip>

                            <Tooltip content="Delete question">
                              <IconButton
                                type="button"
                                aria-label={`Delete question ${questionNumber} (${questionHeading})`}
                                size="xs"
                                variant="ghost"
                                onClick={() => deleteElementById(el.id)}
                              >
                                <LuTrash2 />
                              </IconButton>
                            </Tooltip>
                          </HStack>
                        </Flex>

                        <Accordion.ItemContent>
                          <Accordion.ItemBody>
                            <Box display="grid" gap="3">
                              {el.type === PASSTHROUGH_TYPE ? (
                                <Box borderWidth="1px" rounded="md" p="3">
                                  <Text fontSize="sm" color="fg.muted">
                                    This is a <b>{passthroughSourceType(el)}</b> question. The visual builder has no
                                    editor for this type, so it is preserved exactly as written — edit it in the JSON
                                    editor below. You can still reorder or delete it here.
                                  </Text>
                                </Box>
                              ) : (
                                <>
                                  {/* Question name: also the key its answers are saved under */}
                                  <Field.Root invalid={!!repeat}>
                                    <Field.Label fontSize="sm" color="gray.600" mb="1">
                                      Question {questionNumber} name
                                    </Field.Label>
                                    <Input
                                      size="sm"
                                      value={el.name ?? ""}
                                      onChange={(e) => updateQuestionName(el.id, e.target.value)}
                                      placeholder={`${label} question`}
                                    />
                                    {repeat && <Field.ErrorText>{repeat.message}</Field.ErrorText>}
                                  </Field.Root>

                                  {/* Description */}
                                  <Field.Root>
                                    <Field.Label fontSize="sm" color="gray.600" mb="1">
                                      Description
                                      <VisuallyHidden> (Question {questionNumber})</VisuallyHidden>
                                    </Field.Label>
                                    <Textarea
                                      size="sm"
                                      value={el.description ?? ""}
                                      onChange={(e) => updateElementField(el.id, "description", e.target.value)}
                                      placeholder="Optional helper text"
                                    />
                                  </Field.Root>

                                  {/* Required toggle */}
                                  <Box>
                                    <Switch.Root
                                      checked={!!el.isRequired}
                                      onCheckedChange={(detail) =>
                                        updateElementField(el.id, "isRequired", detail.checked)
                                      }
                                      display="flex"
                                      alignItems="center"
                                      gap="2"
                                    >
                                      <Switch.HiddenInput />
                                      <Switch.Control />
                                      <Switch.Label>
                                        Required
                                        <VisuallyHidden> (Question {questionNumber})</VisuallyHidden>
                                      </Switch.Label>
                                    </Switch.Root>
                                  </Box>

                                  {/* ======= NEW: Choices/Options blocks ======= */}

                                  {/* RadioGroup / Checkbox: Choices editor */}
                                  {(el.type === "radiogroup" || el.type === "checkbox") && (
                                    <Box mt="2" p="3" borderWidth="1px" rounded="md">
                                      <Heading as="h4" size="sm" mb="3">
                                        Choices
                                      </Heading>

                                      <Stack gap="2">
                                        {(el.choices ?? []).map((c, i) => (
                                          <HStack key={i} align="start">
                                            <Input
                                              size="sm"
                                              flex="1"
                                              value={String(c.value)}
                                              placeholder={`Value ${i + 1}`}
                                              aria-label={`Question ${questionNumber} choice ${i + 1} value`}
                                              onChange={(e) => {
                                                const list = [...(el.choices ?? [])];
                                                const curr = list[i] ?? { value: "" };
                                                list[i] = {
                                                  ...curr,
                                                  value: nextChoiceValue(curr, e.target.value)
                                                };
                                                updateElementFields(el.id, { choices: list });
                                              }}
                                            />
                                            <Input
                                              size="sm"
                                              flex="1"
                                              value={c.text ?? ""}
                                              // A localized label is a per-locale object. It round-trips
                                              // untouched, but there is no sensible single-line edit for
                                              // it, and typing here would drop every other translation.
                                              disabled={c.raw?.text !== undefined && typeof c.raw.text !== "string"}
                                              placeholder={
                                                c.raw?.text !== undefined && typeof c.raw.text !== "string"
                                                  ? "Localized - edit in the JSON editor"
                                                  : `Label ${i + 1} (optional)`
                                              }
                                              aria-label={`Question ${questionNumber} choice ${i + 1} label`}
                                              onChange={(e) => {
                                                const list = [...(el.choices ?? [])];
                                                const curr = list[i] ?? { value: "" };
                                                const text = e.target.value;
                                                list[i] = text ? { ...curr, text } : { ...curr, text: undefined };
                                                updateElementFields(el.id, { choices: list });
                                              }}
                                            />
                                            <HStack>
                                              <IconButton
                                                type="button"
                                                aria-label={`Move question ${questionNumber} choice ${i + 1} up`}
                                                size="sm"
                                                variant="ghost"
                                                onClick={() => {
                                                  const list = [...(el.choices ?? [])];
                                                  if (i > 0) {
                                                    const [item] = list.splice(i, 1);
                                                    list.splice(i - 1, 0, item);
                                                    updateElementFields(el.id, { choices: list });
                                                  }
                                                }}
                                              >
                                                <Span>↑</Span>
                                              </IconButton>
                                              <IconButton
                                                type="button"
                                                aria-label={`Move question ${questionNumber} choice ${i + 1} down`}
                                                size="sm"
                                                variant="ghost"
                                                onClick={() => {
                                                  const list = [...(el.choices ?? [])];
                                                  if (i < list.length - 1) {
                                                    const [item] = list.splice(i, 1);
                                                    list.splice(i + 1, 0, item);
                                                    updateElementFields(el.id, { choices: list });
                                                  }
                                                }}
                                              >
                                                <Span>↓</Span>
                                              </IconButton>
                                              <IconButton
                                                type="button"
                                                aria-label={`Remove question ${questionNumber} choice ${i + 1}`}
                                                size="sm"
                                                colorScheme="red"
                                                variant="ghost"
                                                onClick={() => {
                                                  const list = [...(el.choices ?? [])].filter((_, j) => j !== i);
                                                  const safe = list.length > 0 ? list : [{ value: "Item 1" }];
                                                  updateElementFields(el.id, { choices: safe });
                                                }}
                                              >
                                                <Span>✕</Span>
                                              </IconButton>
                                            </HStack>
                                          </HStack>
                                        ))}

                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          onClick={() => {
                                            const curr = el.choices ?? [];
                                            const n = curr.length + 1;
                                            const next = [...curr, { value: `Item ${n}` }];
                                            updateElementFields(el.id, { choices: next });
                                          }}
                                        >
                                          Add choice
                                        </Button>
                                      </Stack>
                                    </Box>
                                  )}

                                  {/* Boolean: True/False labels */}
                                  {el.type === "boolean" && (
                                    <Box mt="2" p="3" borderWidth="1px" rounded="md">
                                      <Heading as="h4" size="sm" mb="3">
                                        Options
                                      </Heading>
                                      <HStack>
                                        <Field.Root flex="1">
                                          <Field.Label fontSize="sm" color="gray.600" mb="1">
                                            True label
                                            <VisuallyHidden> (Question {questionNumber})</VisuallyHidden>
                                          </Field.Label>
                                          <Input
                                            size="sm"
                                            value={el.labelTrue ?? ""}
                                            onChange={(e) => updateElementFields(el.id, { labelTrue: e.target.value })}
                                          />
                                        </Field.Root>
                                        <Field.Root flex="1">
                                          <Field.Label fontSize="sm" color="gray.600" mb="1">
                                            False label
                                            <VisuallyHidden> (Question {questionNumber})</VisuallyHidden>
                                          </Field.Label>
                                          <Input
                                            size="sm"
                                            value={el.labelFalse ?? ""}
                                            onChange={(e) => updateElementFields(el.id, { labelFalse: e.target.value })}
                                          />
                                        </Field.Root>
                                      </HStack>
                                    </Box>
                                  )}
                                  {/* Rating: scale bounds and end labels */}
                                  {el.type === "rating" && (
                                    <Box mt="2" p="3" borderWidth="1px" rounded="md">
                                      <Heading as="h4" size="sm" mb="3">
                                        Scale
                                      </Heading>
                                      {el.rateValues && el.rateValues.length > 0 ? (
                                        <Text fontSize="sm" color="fg.muted">
                                          This question defines {el.rateValues.length} explicit scale points, which take
                                          precedence over a numeric range. Edit them in the JSON editor below to keep
                                          their stored values intact — changing a value would orphan responses already
                                          submitted against it.
                                        </Text>
                                      ) : (
                                        <HStack>
                                          <Field.Root flex="1">
                                            <Field.Label fontSize="sm" color="gray.600" mb="1">
                                              Minimum
                                              <VisuallyHidden> (Question {questionNumber})</VisuallyHidden>
                                            </Field.Label>
                                            <Input
                                              size="sm"
                                              type="number"
                                              value={el.rateMin ?? ""}
                                              onChange={(e) =>
                                                updateElementFields(el.id, {
                                                  rateMin: e.target.value === "" ? undefined : Number(e.target.value)
                                                })
                                              }
                                            />
                                          </Field.Root>
                                          <Field.Root flex="1">
                                            <Field.Label fontSize="sm" color="gray.600" mb="1">
                                              Maximum
                                              <VisuallyHidden> (Question {questionNumber})</VisuallyHidden>
                                            </Field.Label>
                                            <Input
                                              size="sm"
                                              type="number"
                                              value={el.rateMax ?? ""}
                                              onChange={(e) =>
                                                updateElementFields(el.id, {
                                                  rateMax: e.target.value === "" ? undefined : Number(e.target.value)
                                                })
                                              }
                                            />
                                          </Field.Root>
                                        </HStack>
                                      )}
                                      <HStack mt="3">
                                        <Field.Root flex="1">
                                          <Field.Label fontSize="sm" color="gray.600" mb="1">
                                            Low end label
                                            <VisuallyHidden> (Question {questionNumber})</VisuallyHidden>
                                          </Field.Label>
                                          <Input
                                            size="sm"
                                            value={el.minRateDescription ?? ""}
                                            placeholder="e.g. Strongly disagree"
                                            onChange={(e) =>
                                              updateElementFields(el.id, {
                                                minRateDescription: e.target.value || undefined
                                              })
                                            }
                                          />
                                        </Field.Root>
                                        <Field.Root flex="1">
                                          <Field.Label fontSize="sm" color="gray.600" mb="1">
                                            High end label
                                            <VisuallyHidden> (Question {questionNumber})</VisuallyHidden>
                                          </Field.Label>
                                          <Input
                                            size="sm"
                                            value={el.maxRateDescription ?? ""}
                                            placeholder="e.g. Strongly agree"
                                            onChange={(e) =>
                                              updateElementFields(el.id, {
                                                maxRateDescription: e.target.value || undefined
                                              })
                                            }
                                          />
                                        </Field.Root>
                                      </HStack>
                                    </Box>
                                  )}
                                  {/* ======= /NEW ======= */}
                                </>
                              )}
                            </Box>
                          </Accordion.ItemBody>
                        </Accordion.ItemContent>
                      </Accordion.Item>
                    );
                  })}
                </Accordion.Root>
              </Box>
            )}

            <Separator />

            {/* Bottom: add question buttons */}
            <HStack
              justify="flex-start"
              wrap="wrap"
              gap="2"
              position="sticky"
              bottom="0"
              bg="white"
              _dark={{ bg: "gray.900" }}
              zIndex="1"
              pt="2"
              pb="2"
              borderTopWidth="1px"
            >
              <Button size="sm" type="button" onClick={() => addElementToCurrentPage("text")}>
                + Short Text
              </Button>
              <Button size="sm" type="button" onClick={() => addElementToCurrentPage("comment")}>
                + Long Text
              </Button>
              <Button size="sm" type="button" onClick={() => addElementToCurrentPage("radiogroup")}>
                + Single Choice
              </Button>
              <Button size="sm" type="button" onClick={() => addElementToCurrentPage("checkbox")}>
                + Checkboxes
              </Button>
              <Button size="sm" type="button" onClick={() => addElementToCurrentPage("boolean")}>
                + Yes / No
              </Button>
              <Button size="sm" type="button" onClick={() => addElementToCurrentPage("rating")}>
                + Rating
              </Button>
            </HStack>
          </Flex>
        )}
      </Box>
    </Flex>
  );
};

export default SurveyBuilder;
