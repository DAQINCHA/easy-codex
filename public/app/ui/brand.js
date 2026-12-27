// Share the favicon's C and command prompt in both color themes.
export function brandMark(className = "") {
  return `<svg class="brand-mark ${className}" viewBox="0 0 32 32" aria-hidden="true">
    <use href="/assets/icons/favicon.svg#brand"/>
  </svg>`;
}
