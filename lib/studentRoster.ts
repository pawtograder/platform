type RosterRole = {
  id: number;
  class_section_id: number | null;
  lab_section_id: number | null;
};

/**
 * Whether `next` is the same student roster as `previous`: the same enrollments, each still in the
 * same class and lab section. useAllStudentRoles keeps the previous array when this holds, so its
 * consumers don't re-render on unrelated updates, but a section move still reaches them (the
 * gradebook groups release targets by section).
 */
export function sameStudentRoster(previous: readonly RosterRole[], next: readonly RosterRole[]): boolean {
  if (previous.length !== next.length) return false;
  const nextById = new Map(next.map((r) => [r.id, r]));
  return previous.every((r) => {
    const n = nextById.get(r.id);
    return n !== undefined && n.class_section_id === r.class_section_id && n.lab_section_id === r.lab_section_id;
  });
}
