/** True when Create should open the roster prompt popup because no roster is selected. */
export function shouldNudgeRoster(o: {
  templateCount: number;
  selectedTemplate: string;
  isBotProject: boolean;
}): boolean {
  return o.templateCount > 0 && !o.selectedTemplate && !o.isBotProject;
}
