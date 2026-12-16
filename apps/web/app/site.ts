// Facts about the site that aren't words to translate: addresses, dates,
// files and lists of keys. The words people read are in messages/en.json and
// reach the pages through content.ts.

// bigappleconnect.com redirects to the www host, so www is canonical.
export const SITE_URL = "https://www.bigappleconnect.com";
export const SITE_NAME = "Big Apple Connect Box";
export const SHORT_NAME = "Connect Box";
// Match the homepage colors in globals.css where CSS isn't available.
export const BRAND = { ink: "#073f35", paper: "#fffdf7", mint: "#e5f6ed", sun: "#ffd583" } as const;
export const CITY_PROGRAM_URL = "https://access.nyc.gov/programs/big-apple-connect/";
export const FCC_LABEL_URL = "https://docs.fcc.gov/public/attachments/DOC-401799A1.pdf";
export const MLAB_PRIVACY_URL = "https://www.measurementlab.net/privacy/";
export const REPO = "https://github.com/malewis5/big-apple-connect-box";

// Where partners, press and people with private questions write. Google
// Workspace delivers it to the maintainer; see README.md, "Email".
export const CONTACT_EMAIL = "hello@bigappleconnect.com";

// The language of the words on every page. The site has one for now; see
// i18n/request.ts before adding another.
export const DEFAULT_LOCALE = "en";

// The day each page's words last changed, as YYYY-MM-DD. The sitemap tells
// search engines this date, so change it whenever that page's words in
// messages/en.json change.
export const HOME_UPDATED = "2026-12-16";
export const PAGE_UPDATED = {
  about: "2026-12-16",
  contact: "2026-12-16",
  privacy: "2026-12-16",
} as const;

// The About, Contact and Privacy pages, in the order the footer lists them.
export const INFO_PAGES = ["about", "contact", "privacy"] as const;
export type InfoSlug = (typeof INFO_PAGES)[number];

// The answers to the signup form's optional "I am a..." question. Each one
// has a label in messages/en.json under Home.signup.roles, and is saved in
// Resend as the contact's `role` property.
export const SIGNUP_ROLES = ["resident", "advocate", "government", "press", "other"] as const;
export type SignupRole = (typeof SIGNUP_ROLES)[number];
