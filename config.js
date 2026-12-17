// Connect the POS to your Supabase project.
// In Supabase: Project Settings > API Keys (and Data API for the URL).
//
// Use the PUBLISHABLE key (starts with sb_publishable_) or the older "anon" key.
// Never put the secret or service_role key here: anyone who opens the site could read it.
//
// While these are empty the POS runs in practice mode and saves nothing to a database.
window.YUMFIT_CONFIG = {
  supabaseUrl: "https://omedvdztynuaypcgrtym.supabase.co",
  supabaseKey: "sb_publishable_qcNSv5VOm1Iwhj2T1XyvHg_Twyjydfn",
};
