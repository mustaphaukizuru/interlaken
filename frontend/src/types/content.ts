/** Shape of GET /api/v1/content/settings/ (apps/content — CMS Phase 1). */
export interface MenuItem { label: string; to: string; icon?: string }
export interface MenuGroup { label: string; items: MenuItem[] }

export interface SiteSettings {
  phone_display: string;
  phone_e164: string;
  whatsapp_number: string;
  contact_email: string;
  address: string;
  maps_url: string;
  office_hours: string;
  /** YouTube/Vimeo URL del video institucional; '' = sección oculta. */
  video_url: string;
  hero_video_url?: string;
  facebook_url: string;
  instagram_url: string;
  youtube_url: string;
  /** CMS menu (P3-7). Empty = built-in menu. */
  menu?: MenuGroup[];
  /** Header buttons, footer text, mobile CTA (lib/siteChrome). {} = built-in copy. */
  chrome?: Partial<import('@/lib/siteChrome').SiteChrome> & import('@/lib/siteChrome').SiteTexts;
  /** Official SEP registrations (P3-8). Empty = built-in flyer values. */
  sep_incorporations?: { level: 'Preescolar' | 'Primaria' | 'Secundaria'; label: string }[];
  /** «Permitir iniciar la ficha sin enlace» (Ajustes): off = only the school's private link opens a ficha. */
  admissions_public_start?: boolean;
  /** Ajustes: from which month the site announces the next school cycle ({{ciclo}}); 1 = January. */
  admissions_next_from_month?: number;
  /** Costos: the year each price group was published for ({fees: 2027, ...}); set in «Costos y precios». */
  pricing_years?: Partial<Record<string, number>>;
  /** Ajustes «Fotos de la credencial» (admin settings only): families may upload their child's photo. */
  families_upload_photos?: boolean;
  /** Ajustes «Alergias en la cafetería» (also public: the texts on who sees allergies follow it). Off by default. */
  cafeteria_shows_allergies?: boolean;
  /** Ajustes «Solicitudes de factura» (admin only, never public): who receives each request. */
  billing_emails?: string[];
  /** Owner points B8: «Avisos de nuevos inscritos» per section (admin only). */
  enrolled_notice_emails?: Partial<Record<'preescolar' | 'primaria' | 'secundaria' | 'direccion', string[]>>;
  updated_at?: string;
}
