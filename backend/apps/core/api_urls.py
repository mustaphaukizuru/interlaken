"""
Core API routes (mounted at /api/v1/core/). Kept separate from core/urls.py,
which only carries the SPA catch-all + WhatsApp redirect.
"""
from django.urls import path

from . import views
from .client_errors import ClientErrorView

urlpatterns = [
    path('admin/audit/', views.AdminAuditLogView.as_view(), name='core-admin-audit'),
    path('admin/system-status/', views.SystemStatusView.as_view(), name='core-system-status'),
    path('admin/audit/export/', views.AdminAuditExportView.as_view(), name='core-admin-audit-export'),
    path('badges/', views.PortalBadgesView.as_view(), name='core-badges'),
    # Browser error reports (public, rate-limited): apps/core/client_errors.py.
    path('client-errors/', ClientErrorView.as_view(), name='core-client-errors'),
    path('admin/contact-messages/', views.ContactInboxView.as_view(), name='core-contact-inbox'),
    path('admin/contact-messages/export/', views.ContactInboxExportView.as_view(),
         name='core-contact-inbox-export'),
    path('admin/contact-messages/bulk/', views.ContactInboxBulkView.as_view(),
         name='core-contact-inbox-bulk'),
    path('admin/contact-messages/<int:pk>/', views.ContactMessageHandleView.as_view(), name='core-contact-handle'),
]
