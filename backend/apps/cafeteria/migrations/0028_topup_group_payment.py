# Owner points 2026-12-01 (D3): one card payment for several children.
# Additive: a nullable link from each child's top-up to the shared payment.
# Existing rows keep it empty (single-child payments use Payment.related_topup).
import django.db.models.deletion
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("cafeteria", "0027_desk_transfer"),
        ("payments", "0007_billing_profile"),
    ]

    operations = [
        migrations.AddField(
            model_name="topuprequest",
            name="group_payment",
            field=models.ForeignKey(
                blank=True,
                help_text="One card payment for several children: the payment this top-up is part of.",
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name="group_topups",
                to="payments.payment",
            ),
        ),
    ]
