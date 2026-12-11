"""
remind_unfinished_payments: tell a family, once, that a card top-up it started
was not completed (nothing charged, where to try again).

OFF unless ``UNFINISHED_PAYMENT_REMINDERS=true``: with it off this command
prints nothing and sends nothing, so the crontab line is harmless. The rules
are in ``apps.payments.reminders``.

    python manage.py remind_unfinished_payments             # send what is due
    python manage.py remind_unfinished_payments --dry-run   # say what would be sent
"""

from django.core.management.base import BaseCommand

from apps.payments import reminders


class Command(BaseCommand):
    help = "Tell families once about a card top-up they left unfinished (off by default)."

    def add_arguments(self, parser):
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Report what would be sent, on or off. Sends and records nothing.",
        )

    def handle(self, *args, dry_run, **options):
        if not reminders.enabled() and not dry_run:
            return  # silent: the cron line runs every half hour
        result = reminders.send_unfinished_reminders(dry_run=dry_run)
        skipped = ", ".join(f"{why}: {n}" for why, n in sorted(result["skipped"].items()))
        if dry_run:
            state = "on" if reminders.enabled() else "OFF"
            self.stdout.write(
                f"DRY RUN (reminders are {state}): would tell {result['sent']} child(ren)'s "
                f"families, payments {result['payments']}; not told: {skipped or 'none'}"
            )
            return
        if result["sent"] or result["skipped"]:
            self.stdout.write(
                f"unfinished reminders: {result['sent']} sent to {result['people']} people, "
                f"payments {result['payments']}; not told: {skipped or 'none'}"
            )
