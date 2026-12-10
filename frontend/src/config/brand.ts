/** Branding is configurable: change VITE_APP_NAME (and public/favicon.svg) to rebrand the whole app. */
export const brand = {
  name: (import.meta.env.VITE_APP_NAME as string | undefined) || 'NCall AI',
  tagline: 'Sales Call Intelligence',
  company: 'By Naume',
};
