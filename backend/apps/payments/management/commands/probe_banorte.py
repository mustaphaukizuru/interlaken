"""
probe_banorte: can Banorte's payment window open right now? (daily, 06:25)

Complements ``check_banorte`` (configuration and certificate, no network)
with what only the network can tell: Banorte's host answers over TLS and the
two script files the family's browser loads are there. It also repeats the
local checks, so one run says everything that can be proven WITHOUT a
transaction (``apps/payments/probe.py`` lists the six checks).

It never creates, authorizes, captures, refunds or leaves pending anything at
the bank and never calls an endpoint that takes a card or an amount: a TLS
handshake and two ``GET`` requests for public static files, nothing else.

    python manage.py probe_banorte              # run, record, alert on failure
    python manage.py probe_banorte --dry-run    # print only: no record, no email
    python manage.py probe_banorte --warn-days 45

The result is stored in ``OpsStatus`` (``banorte_probe``) for the «Salud de
pagos» panel and the weekly summary. On failure the active admins get one
email (then at most weekly while the same checks fail); success is quiet. A
network error never raises and the command always ends normally: read the
output, the panel or the email, not the exit status.
"""

from django.core.management.base import BaseCommand

from apps.payments import probe
from apps.payments.health import CERT_WARN_DAYS


class Command(BaseCommand):
    help = "Probe Banorte without a transaction: TLS, script files, certificate, configuration."

    def add_arguments(self, parser):
        parser.add_argument(
            "--warn-days",
            type=int,
            default=CERT_WARN_DAYS,
            help="Fail when the certificate expires within this many days.",
        )
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Print the result only: nothing is recorded and no email is sent.",
        )

    def handle(self, *args, warn_days, dry_run, **options):
        result = probe.run(warn_days=warn_days)
        for check in result["checks"]:
            mark = "omitida" if check["skipped"] else ("OK" if check["ok"] else "FALLA")
            line = f"[{mark}] {probe.CHECK_LABELS[check['key']]}: {check['detail']}"
            self.stdout.write(line if check["ok"] else self.style.ERROR(line))
        if dry_run:
            self.stdout.write("dry run: nothing recorded, no email")
        else:
            probe.record(result)
            outcome = probe.notify(result)
            if outcome != "ok":
                self.stdout.write(outcome)
        if result["ok"]:
            self.stdout.write(self.style.SUCCESS("Prueba de Banorte: OK"))
        else:
            failed = len(probe.failed_checks(result))
            self.stdout.write(self.style.ERROR(f"Prueba de Banorte: {failed} con falla"))
