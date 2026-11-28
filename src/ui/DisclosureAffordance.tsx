import { Icon } from "./icons";

/** Visible label and direction for native details/summary disclosures. */
export function DisclosureAffordance() {
  return (
    <span className="today-disclosure-affordance" aria-hidden="true">
      <span className="today-disclosure-label today-disclosure-label-closed">Expand</span>
      <span className="today-disclosure-label today-disclosure-label-open">Collapse</span>
      <Icon name="chevronDown" size={17} className="today-disclosure-chevron" />
    </span>
  );
}
