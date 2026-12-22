"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject } from "react";
import { CompleteEvent, Model, ValueChangedEvent } from "survey-core";
import { Survey, PopupSurvey } from "survey-react-ui";
import { useColorMode } from "@/components/ui/color-mode";
import { AccessibleDark, AccessibleLight } from "@/components/survey/surveyThemes";
import "survey-core/survey-core.css";
import { Json } from "@/utils/supabase/SupabaseTypes";

interface SurveyComponentProps {
  surveyJson: Json;
  /**
   * The survey's database title. Shown instead of any title inside `surveyJson`;
   * without it the JSON title shows.
   */
  title?: string;
  /**
   * Tag for the survey title. "h1" (the default) makes it the page heading, as on the
   * student survey page. Pass "div" where the surrounding UI already has the heading,
   * such as a dialog title, so the survey title shows as text without a second heading.
   */
  titleTag?: "h1" | "div";
  isPopup?: boolean;
  isExpanded?: boolean;
  onComplete?: (survey: Model, options: CompleteEvent) => void;
  onValueChanged?: (survey: Model, options: ValueChangedEvent) => void;
  initialData?: Json;
  readOnly?: boolean;
  /**
   * Holds the live SurveyJS model so the parent can set `data` explicitly (for example after
   * fetching a submitted row that this tab may no longer edit). Becoming read-only never updates
   * the model by itself.
   */
  surveyModelRef?: MutableRefObject<Model | null>;
}

export default function SurveyComponent({
  surveyJson,
  title,
  titleTag = "h1",
  isPopup = false,
  isExpanded = true,
  onComplete,
  onValueChanged,
  initialData,
  readOnly = false,
  surveyModelRef
}: SurveyComponentProps) {
  // Get color mode to determine theme
  const { colorMode } = useColorMode();

  // The survey definition reaches us as a JSONB column on a row owned by a
  // TableController, so its object identity changes on any realtime update or
  // refetch even when the definition is byte-identical. Keying the model on
  // identity meant a no-op refetch rebuilt the entire question tree —
  // remounting every input and throwing away focus and the screen-reader
  // cursor. Key on content instead (issue #881). The model is then built from
  // the parsed key rather than from `surveyJson` so the memo's dependency stays
  // honest — the definition is JSONB, so round-tripping it is lossless.
  const surveyJsonKey = useMemo(() => JSON.stringify(surveyJson ?? null), [surveyJson]);

  const survey = useMemo(() => {
    const model = new Model(JSON.parse(surveyJsonKey));
    // Accessibility tuning (WCAG 1.3.2 Meaningful Sequence + 1.3.1 Info &
    // Relationships): SurveyJS defaults auto-focus the first answer, which
    // causes VoiceOver to read the choice list before the question prompt.
    // Force the title above the inputs, render titles as real h2 headings
    // so AT can navigate to them, and stop the auto-focus so the question
    // is read in document order.
    model.questionTitleLocation = "top";
    model.focusFirstQuestionAutomatic = false;
    // Commit text answers to the model as they are typed instead of on blur.
    // Under the SurveyJS default ("onBlur") text that has been typed but not
    // blurred exists only in the DOM input: it is outside `survey.data`, so it
    // is never autosaved, and any model→DOM sync overwrites it (SurveyJS text
    // inputs are uncontrolled and get written back imperatively by
    // `updateDomElement`). Screen-reader users routinely move off a field with
    // AT navigation rather than a blur the model acts on, which made required
    // text questions effectively impossible to complete (issue #881).
    model.textUpdateMode = "onTyping";
    // SurveyJS renders titles as <div> by default (settings.titleTags.question);
    // onGetTitleTagName is the supported per-survey override. (A plain
    // `questionTitleTagName` assignment is NOT a SurveyJS API and does nothing.)
    // By default the survey title is the h1 the question h2s sit under: the student
    // survey page has no other top-level heading. `titleTag` opts out (see the prop).
    model.onGetTitleTagName.add((_sender, options) => {
      if ((options.element as { isQuestion?: boolean }).isQuestion) {
        options.tagName = "h2";
      } else if (options.element === model) {
        options.tagName = titleTag;
      }
    });
    return model;
  }, [surveyJsonKey, titleTag]);

  // The database title is the one instructors set and the survey list shows.
  // The JSON title is often the visual builder's "Survey Name" placeholder
  // (issue #1002). The model holds its own copy, so the stored JSON is untouched.
  // A rename can arrive as a realtime update (on the staff channel) while someone is
  // mid-answer, so it updates the existing model instead of rebuilding it (which would
  // discard the answers, page and focus). A layout effect sets it before the first
  // paint, so the JSON title never flashes. Without a database title the JSON title
  // comes back, per-locale values included, or no title if the JSON has none.
  useLayoutEffect(() => {
    if (title) {
      // SurveyJS fills "{name}" in its strings with the answer to question `name`. The
      // database title is plain text, so show it unprocessed, as the survey list does.
      survey.locTitle.onGetTextCallback = (processed, unprocessed) => unprocessed ?? processed;
      survey.title = title;
    } else {
      survey.locTitle.onGetTextCallback = (processed) => processed;
      // setJson(undefined) clears the string without signalling a change, so the old
      // title would stay on screen; an empty string does signal it.
      survey.locTitle.setJson(JSON.parse(surveyJsonKey)?.title ?? "");
    }
  }, [survey, surveyJsonKey, title]);

  useEffect(() => {
    if (colorMode === "dark") {
      survey.applyTheme(AccessibleDark);
    } else {
      survey.applyTheme(AccessibleLight);
    }
  }, [colorMode, survey]);

  // Applying `initialData` is destructive: survey-core's `data` setter wipes
  // `valuesHash` and re-seeds every question, and because text inputs are
  // uncontrolled SurveyJS then writes the model value straight into the live
  // DOM node. Two guards keep that from eating the user's answers (issue #881):
  //
  //  1. A value-equal draft must be a no-op. `initialData` is a fresh object on
  //     every refetch, so an identity-keyed effect re-applied the same draft
  //     and silently replaced whatever was in the focused field.
  //  2. Once the user has edited anything, the saved draft is by definition
  //     behind them, so a late-arriving one must never win. This is the race
  //     the page hits on load: the survey renders before the student's saved
  //     response has been fetched, so answers given in that window would be
  //     overwritten when it lands. The same guard applies when the form becomes
  //     read-only (including the temporary lock while Complete is in flight):
  //     locking alone must not change the model's data.
  const appliedDataKeyRef = useRef<string | null>(null);
  const hasLocalEditsRef = useRef(false);

  // Reset the guards when the model itself is replaced. Declared before the
  // effects below so it runs first on a model swap.
  useEffect(() => {
    appliedDataKeyRef.current = null;
    hasLocalEditsRef.current = false;
  }, [survey]);

  useEffect(() => {
    if (!surveyModelRef) return;
    surveyModelRef.current = survey;
    return () => {
      if (surveyModelRef.current === survey) surveyModelRef.current = null;
    };
  }, [survey, surveyModelRef]);

  useEffect(() => {
    const markEdited = () => {
      hasLocalEditsRef.current = true;
    };
    survey.onValueChanged.add(markEdited);
    return () => {
      survey.onValueChanged.remove(markEdited);
    };
  }, [survey]);

  useEffect(() => {
    if (initialData === undefined) return;
    const dataKey = JSON.stringify(initialData);
    if (dataKey === appliedDataKeyRef.current) return;
    if (hasLocalEditsRef.current) return;
    appliedDataKeyRef.current = dataKey;
    survey.data = initialData;
  }, [initialData, survey]);

  useEffect(() => {
    survey.readOnly = !!readOnly;
  }, [readOnly, survey]);

  useEffect(() => {
    if (!onComplete) return;
    survey.onComplete.add(onComplete);
    return () => {
      survey.onComplete.remove(onComplete);
    };
  }, [onComplete, survey]);

  useEffect(() => {
    if (!onValueChanged) return;
    survey.onValueChanged.add(onValueChanged);
    return () => {
      survey.onValueChanged.remove(onValueChanged);
    };
  }, [onValueChanged, survey]);

  // Render the survey in a pop-up window
  if (isPopup) {
    return <PopupSurvey model={survey} isExpanded={isExpanded} />;
  }

  // Render the survey inside the page
  return <Survey model={survey} />;
}
