// Vite inlines these as data URLs; see `presence.ts`.
declare module "*.wav?inline" {
  const url: string;
  export default url;
}
