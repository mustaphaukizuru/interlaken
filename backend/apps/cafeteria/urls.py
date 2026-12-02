from django.urls import path

from . import admin_data, caja_views, corte_views, views

urlpatterns = [
    path('balance/',                     views.MyBalanceView.as_view(),           name='cafeteria-balance'),
    path('transactions/',                views.MyTransactionsView.as_view(),      name='cafeteria-transactions'),
    path('spending-trend/',              views.MySpendingTrendView.as_view(),     name='cafeteria-spending-trend'),
    path('spending-categories/',         views.MySpendingCategoriesView.as_view(), name='cafeteria-spending-categories'),
    # Digital student card(s): code for QR/barcode + balance + Loyverse stats.
    path('cards/',                       views.MyCardsView.as_view(),             name='cafeteria-cards'),
    path('cards/<int:student_pk>/photo/', views.StudentPhotoView.as_view(),       name='cafeteria-card-photo'),
    # Read-only recent purchases pulled live from Loyverse (does not touch ledger).
    path('loyverse-history/',            views.MyLoyverseHistoryView.as_view(),   name='cafeteria-loyverse-history'),
    path('balance/<int:student_pk>/threshold/', views.UpdateLowBalanceThresholdView.as_view(), name='cafeteria-threshold'),
    path('balance/<int:student_pk>/budget/',    views.UpdateSpendLimitsView.as_view(),         name='cafeteria-budget'),
    path('topup/',                       views.TopUpRequestCreateView.as_view(),  name='cafeteria-topup'),
    path('topup/multi/',                 views.TopUpMultiCreateView.as_view(),    name='cafeteria-topup-multi'),
    # Near-real-time Loyverse receipt push (fail-closed). Two shapes: bare URL
    # (auth via X-Webhook-Token or X-Loyverse-Signature) and a secret-in-URL
    # variant for Loyverse dashboard/access-token webhooks that send no headers.
    path('loyverse/webhook/',            views.LoyverseWebhookView.as_view(),     name='cafeteria-loyverse-webhook'),
    path('loyverse/webhook/<str:token>/', views.LoyverseWebhookView.as_view(),    name='cafeteria-loyverse-webhook-token'),
    # Parent family statement (CSV of children's cafeteria transactions).
    path('statement/',                   views.MyStatementPdfView.as_view(),      name='cafeteria-statement'),
    path('admin/bulk-topup/',            views.AdminBulkTopUpView.as_view(),      name='admin-bulk-topup'),
    path('export/',                      views.ParentExportView.as_view(),        name='cafeteria-export'),
    # On-demand Loyverse poll (parents/staff) — does not wait for cron.
    path('refresh/',                     views.RefreshFromLoyverseView.as_view(), name='cafeteria-refresh'),
    # «Caja»: money taken at the front desk (owner 2026-11-27).
    path('admin/caja/lookup/',               caja_views.CajaLookupView.as_view(),          name='caja-lookup'),
    path('admin/caja/topups/',               caja_views.CajaTopUpListCreateView.as_view(), name='caja-topups'),
    path('admin/caja/topups/<int:pk>/',      caja_views.CajaTopUpDetailView.as_view(),     name='caja-topup'),
    path('admin/caja/topups/<int:pk>/void/', caja_views.CajaVoidView.as_view(),            name='caja-topup-void'),
    path('admin/caja/topups/<int:pk>/verify/', caja_views.CajaVerifyView.as_view(),        name='caja-topup-verify'),
    # «Corte de caja» and «Ingresos de cafetería» (Part 2, owner 2026-11-27).
    path('admin/caja/corte/',                corte_views.CorteView.as_view(),              name='caja-corte'),
    path('admin/caja/cortes/',               corte_views.CortesView.as_view(),             name='caja-cortes'),
    path('admin/caja/corte/close/',          corte_views.CorteCloseView.as_view(),         name='caja-corte-close'),
    path('admin/caja/corte/<int:pk>/reopen/', corte_views.CorteReopenView.as_view(),       name='caja-corte-reopen'),
    path('admin/caja/ingresos/',             corte_views.CajaIngresosView.as_view(),       name='caja-ingresos'),
    path('admin/ingresos/',                  corte_views.IngresosView.as_view(),           name='cafeteria-ingresos'),
    path('admin/ingresos/export/',           corte_views.IngresosExportView.as_view(),     name='cafeteria-ingresos-export'),
    path('admin/balances/',              admin_data.AdminBalancesView.as_view(),       name='admin-balances'),
    path('admin/topup/<int:pk>/apply/',  views.AdminApplyTopUpView.as_view(),     name='admin-apply-topup'),
    path('admin/topup/<int:pk>/pos-loaded/', views.AdminMarkTopUpPosLoadedView.as_view(),
         name='admin-topup-pos-loaded'),
    path('admin/topup/<int:pk>/pos-unloaded/', views.AdminMarkTopUpPosUnloadedView.as_view(),
         name='admin-topup-pos-unloaded'),
    # Paid online top-ups waiting for their POS load (scheduled apply mode).
    path('admin/topup/<int:pk>/apply-paid/', views.AdminApplyPaidTopUpView.as_view(),
         name='admin-topup-apply-paid'),
    path('admin/topup/<int:pk>/link-pos/', views.AdminLinkTopUpToPosView.as_view(),
         name='admin-topup-link-pos'),
    path('admin/topup/<int:pk>/refund-paid/', views.AdminRefundPaidTopUpView.as_view(),
         name='admin-topup-refund-paid'),
    path('admin/sync/<int:pk>/',         views.AdminSyncBalanceView.as_view(),    name='admin-sync-balance'),
    path('admin/sync-all/',              views.AdminSyncAllView.as_view(),        name='admin-sync-all'),
    path('admin/reconcile/<int:pk>/fix/', views.AdminReconcileFixView.as_view(),  name='admin-reconcile-fix'),
    path('admin/sync-health/',           views.AdminSyncHealthView.as_view(),     name='admin-sync-health'),
    # On-demand roster sync (link → import → replay), the same code as the
    # 06:07 cron; body {dry_run: bool}.
    path('admin/sync-roster/',           views.AdminSyncRosterView.as_view(),     name='admin-sync-roster'),

    # Phase D — admin console
    path('admin/topups/',                admin_data.AdminTopUpLogView.as_view(),       name='admin-topups'),
    path('admin/student/<int:pk>/',      views.AdminStudentDetailView.as_view(),  name='admin-student-detail'),
    path('admin/adjust/<int:student_pk>/', views.AdminAdjustBalanceView.as_view(), name='admin-adjust'),
    path('admin/refund/<int:tx_pk>/',    views.AdminRefundView.as_view(),         name='admin-refund'),
    path('admin/reconcile/',             admin_data.AdminReconcileView.as_view(),      name='admin-reconcile'),
    path('admin/low-balance/',           admin_data.AdminLowBalanceView.as_view(),     name='admin-low-balance'),
    path('admin/customers/',             admin_data.AdminLoyverseCustomersView.as_view(), name='admin-customers'),
    path('admin/customers/<str:loyverse_id>/receipts/',
         views.AdminLoyverseCustomerReceiptsView.as_view(), name='admin-customer-receipts'),
    path('admin/export/student/<int:pk>/', views.AdminExportStudentView.as_view(), name='admin-export-student'),

    # Data Ops Phase 6: list contract, exports, bulk and the ajuste masivo import
    # (apps/cafeteria/admin_data.py; docs/API-LISTING.md).
    path('admin/balances/export/',       admin_data.AdminBalancesExportView.as_view(), name='admin-balances-export'),
    path('admin/balances/bulk/',         admin_data.AdminBalancesBulkView.as_view(),   name='admin-balances-bulk'),
    path('admin/balances/import/',       admin_data.AdminAdjustmentImportView.as_view(), name='admin-balances-import'),
    path('admin/balances/import/template/', admin_data.AdminAdjustmentTemplateView.as_view(),
         name='admin-balances-import-template'),
    path('admin/transactions/',          admin_data.AdminTransactionListView.as_view(), name='admin-transactions'),
    path('admin/transactions/export/',   admin_data.AdminTransactionExportView.as_view(),
         name='admin-transactions-export'),
    path('admin/adjustments/',           admin_data.AdminAdjustmentListView.as_view(), name='admin-adjustments'),
    path('admin/topups/export/',         admin_data.AdminTopUpExportView.as_view(),    name='admin-topups-export'),
    path('admin/topups/bulk/',           admin_data.AdminTopUpBulkView.as_view(),      name='admin-topups-bulk'),
    path('admin/low-balance/export/',    admin_data.AdminLowBalanceExportView.as_view(),
         name='admin-low-balance-export'),
    path('admin/customers/export/',      admin_data.AdminLoyverseCustomersExportView.as_view(),
         name='admin-customers-export'),
    path('admin/reconcile/export/',      admin_data.AdminReconcileExportView.as_view(),
         name='admin-reconcile-export'),
    path('admin/reconcile/bulk/',        admin_data.AdminReconcileBulkView.as_view(),  name='admin-reconcile-bulk'),
]
