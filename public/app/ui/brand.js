// Share the favicon's C and command prompt, with the current skin's color.
export function brandMark(className = "") {
  return `<svg class="brand-mark ${className}" viewBox="0 0 32 32" aria-hidden="true">
    <use href="/assets/icons/favicon.svg#brand"/>
  </svg>`;
}
