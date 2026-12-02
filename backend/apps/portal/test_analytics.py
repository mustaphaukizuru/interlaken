"""
Staff analytics endpoint (IK-ADMIN items 6/9): access control, payload shape,
empty-safety, aggregation correctness, query budget and the 60s cache.
"""
from datetime import datetime, timedelta
from datetime import time as dt_time
from decimal import Decimal

import pytest
from django.core.cache import cache
from django.urls import reverse
from django.utils import timezone

from apps.accounts.factories import ParentFactory, StudentProfileFactory, UserFactory
from apps.accounts.models import User
from apps.admissions.models import PreRegistration, Registration, RegistrationDocument
from apps.cafeteria import ingresos
from apps.cafeteria.models import BalanceAdjustment, CafeteriaTransaction
from apps.cafeteria.test_corte_ingresos import _portal, _pos, at, desk_row
from apps.core.models import AuditLog

pytestmark = pytest.mark.django_db

URL = reverse('staff-analytics')


@pytest.fixture(autouse=True)
def _clear_analytics_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def director(db):
    # «Panel de Dirección» is admin-only (QA 2026-11-24).
    return UserFactory(role=User.Role.ADMIN, email='direccion@interlaken.edu.mx')


class TestAccess:
    def test_anonymous_401(self, api_client):
        assert api_client.get(URL).status_code == 401

    def test_parent_403(self, api_client, parent_user):
        api_client.force_authenticate(parent_user)
        assert api_client.get(URL).status_code == 403

    def test_student_403(self, api_client, student_user):
        api_client.force_authenticate(student_user)
        assert api_client.get(URL).status_code == 403

    @pytest.mark.parametrize('areas', [[], ['cafeteria'], ['alumnos', 'accesos', 'admisiones',
                                                         'visitas', 'mensajes', 'comunicados']])
    def test_staff_403_whatever_their_areas(self, api_client, areas):
        # Whole-school numbers (admissions, ARCO, money): a teacher or a
        # cashier read them before (QA 2026-11-24).
        api_client.force_authenticate(UserFactory(role=User.Role.STAFF, staff_areas=areas))
        assert api_client.get(URL).status_code == 403

    def test_admin_200(self, api_client, admin_user):
        api_client.force_authenticate(admin_user)
        assert api_client.get(URL).status_code == 200


class TestEmptySafety:
    """With zero rows in the DB the shapes must still render a dashboard."""

    def test_shape_with_no_data(self, api_client, director):
        api_client.force_authenticate(director)
        data = api_client.get(URL).json()

        assert set(data) == {'funnel', 'admissions', 'payments', 'cafeteria', 'documents',
                             'circulars', 'arco', 'range_days', 'generated_at'}
        assert [f['count'] for f in data['funnel']] == [0] * 7
        assert data['cafeteria']['adoption']['wallet_rate'] is None
        assert data['range_days'] == 30
        # Funnels are zero-filled with every status key present.
        assert data['admissions']['pre_funnel'] == {
            'pending': 0, 'contacted': 0, 'enrolled': 0, 'rejected': 0}
        assert data['admissions']['reg_funnel']['draft'] == 0
        assert data['admissions']['referrals'] == []
        assert data['payments']['this_month'] == {'total': 0.0, 'count': 0}
        assert data['payments']['last_month_to_date'] == {'total': 0.0, 'count': 0}
        # No overdue-invoice KPI: the app does not bill tuition.
        assert 'overdue' not in data['payments']
        # Full 30-day series of zeros (all three daily series).
        assert len(data['admissions']['series']) == 30
        assert len(data['payments']['series']) == 30
        assert len(data['cafeteria']['series']) == 30
        assert all(p['topups'] == 0.0 and p['purchases'] == 0.0
                   for p in data['cafeteria']['series'])
        assert data['documents'] == {'in_review': 0}
        # No announcement read-tracking exists → read_rate is null by design.
        assert data['circulars'] == {'active': 0, 'read_rate': None}
        assert data['arco'] == {'open': 0, 'overdue': 0}


class TestAggregation:
    def test_counts_and_sums(self, api_client, director):
        now = timezone.now()
        PreRegistration.objects.create(
            child_first_name='A', child_last_name='B', child_dob='2019-01-01',
            level='preescolar', grade_applying='K2', parent_name='P',
            parent_email='p@x.mx', parent_phone='555', referral_source='Facebook')
        PreRegistration.objects.create(
            child_first_name='C', child_last_name='D', child_dob='2018-01-01',
            level='primaria', grade_applying='1', parent_name='Q',
            parent_email='q@x.mx', parent_phone='556', referral_source='Facebook',
            status=PreRegistration.Status.CONTACTED)
        reg = Registration.objects.create(
            child_first_name='E', child_last_name='F', child_dob='2017-01-01',
            level='primaria', grade_applying='2', parent1_name='R',
            parent1_email='r@x.mx', parent1_phone='557',
            status=Registration.Status.SUBMITTED)
        RegistrationDocument.objects.create(
            registration=reg, doc_type='photo', file='admissions/1/x.jpg',
            filename='x.jpg', file_size=10)

        profile = StudentProfileFactory(parents=[ParentFactory()])
        # A14: income is the «Ingresos» report (here a portal card top-up).
        _portal(profile, '1500.00', now)

        # loyverse_receipt_id is unique — give each test row a distinct one.
        CafeteriaTransaction.objects.create(
            student=profile, transaction_type=CafeteriaTransaction.TxType.TOPUP,
            amount=Decimal('200.00'), date=now, loyverse_receipt_id='t-topup-1')
        CafeteriaTransaction.objects.create(
            student=profile, transaction_type=CafeteriaTransaction.TxType.PURCHASE,
            amount=Decimal('45.50'), date=now, loyverse_receipt_id='t-purchase-1')

        api_client.force_authenticate(director)
        data = api_client.get(URL).json()

        assert data['admissions']['pre_funnel']['pending'] == 1
        assert data['admissions']['pre_funnel']['contacted'] == 1
        assert data['admissions']['reg_funnel']['submitted'] == 1
        assert data['admissions']['referrals'] == [{'source': 'Facebook', 'count': 2}]
        assert data['payments']['this_month'] == {'total': 1500.0, 'count': 1}
        today_point = data['cafeteria']['series'][-1]
        # Wallet credits: the 200 above plus the portal load's own ledger row.
        assert today_point['topups'] == 1700.0
        assert today_point['purchases'] == 45.5
        assert data['admissions']['series'][-1]['count'] == 2
        assert data['payments']['series'][-1]['total'] == 1500.0
        assert data['documents']['in_review'] == 1


class TestMonthOverMonthWindow:
    """The MoM delta must compare this month-to-date against the SAME span of
    last month, not the full prior month (which fakes a decline early on)."""

    def _pay(self, day, amount):
        child = StudentProfileFactory(parents=[ParentFactory()])
        _portal(child, amount, timezone.make_aware(datetime.combine(day, dt_time(12, 0))))

    def test_prev_month_to_date_is_a_clamped_prefix(self, api_client, director):
        today = timezone.localdate()
        month_start = today.replace(day=1)
        prev_month_start = (month_start - timedelta(days=1)).replace(day=1)
        last_day_prev = month_start - timedelta(days=1)

        self._pay(prev_month_start, '1000.00')  # first day → always in-window
        self._pay(last_day_prev, '500.00')      # last day → only when late in month

        api_client.force_authenticate(director)
        pay = api_client.get(URL).json()['payments']

        # Full prior month sees both; to-date is a prefix that always includes
        # day 1 and never exceeds the full month.
        assert pay['last_month']['total'] == 1500.0
        assert pay['last_month_to_date']['total'] >= 1000.0
        assert pay['last_month_to_date']['total'] <= pay['last_month']['total']


class TestIncomeMatchesIngresosReport:
    """A14: the Inicio «Ingresos» card counted only online card payments. It now
    uses the «Ingresos» report itself, so the two can never disagree."""

    def test_thirty_day_income_equals_the_ingresos_report(self, api_client, director):
        today = timezone.localdate()
        child = StudentProfileFactory(parents=[ParentFactory()], loyverse_id='lv-a14')
        desk = UserFactory(role=User.Role.STAFF, staff_areas=['caja'])
        _portal(child, '300', at(today - timedelta(days=2), 8))       # portal card
        _portal(child, '999', at(today - timedelta(days=2), 9), refunded=True)  # refunded: out
        desk_row(desk, child, '200', 'cash', when=at(today - timedelta(days=3), 10))
        desk_row(desk, child, '150', 'card', when=at(today - timedelta(days=5), 11))
        desk_row(desk, child, '70', 'transfer', when=at(today, 9))
        desk_row(desk, child, '500', 'cash', when=at(today - timedelta(days=1), 12), voided=True)  # out
        _pos(child, '80', at(today - timedelta(days=1), 13))           # POS cash recarga
        reversed_pos = _pos(child, '45', at(today - timedelta(days=1), 14))
        BalanceAdjustment.objects.create(
            student=child, amount=Decimal('-45'), reason='Recarga duplicada',
            source_transaction=reversed_pos)                            # reversed: out
        _portal(child, '400', at(today - timedelta(days=40), 10))      # outside the 30 days

        api_client.force_authenticate(director)
        pay = api_client.get(URL).json()['payments']
        rep = ingresos.report(today - timedelta(days=29), today)

        assert sum(p['total'] for p in pay['series']) == float(rep['totals']['total']) == 800.0
        assert [p['date'] for p in pay['series']] == [r['day'].isoformat() for r in rep['rows']]
        assert [p['total'] for p in pay['series']] == [float(r['total']) for r in rep['rows']]
        month = ingresos.report(today.replace(day=1), today)['totals']
        assert pay['this_month'] == {'total': float(month['total']), 'count': month['count']}

    def test_mirrored_loads_are_not_counted_twice(self, api_client, director):
        """A portal top-up writes its own «topup-payment-» ledger row when it is
        loaded: income counts the payment once, not the mirror too."""
        child = StudentProfileFactory(parents=[ParentFactory()])
        _portal(child, '250', timezone.now())
        assert CafeteriaTransaction.objects.filter(student=child).count() == 1  # the mirror row

        api_client.force_authenticate(director)
        pay = api_client.get(URL).json()['payments']
        assert pay['this_month'] == {'total': 250.0, 'count': 1}
        assert pay['series'][-1]['total'] == 250.0


class TestPerformanceAndCache:
    def test_query_budget_no_n_plus_1(self, api_client, director,
                                      django_assert_max_num_queries):
        # Data volume must not change the query count (pure aggregation).
        profile = StudentProfileFactory()
        now = timezone.now()
        for i in range(25):
            PreRegistration.objects.create(
                child_first_name=f'N{i}', child_last_name='X',
                child_dob='2019-01-01', level='preescolar', grade_applying='K',
                parent_name='P', parent_email=f'p{i}@x.mx', parent_phone='5')
            CafeteriaTransaction.objects.create(
                student=profile,
                transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                amount=Decimal('10.00'), date=now - timedelta(days=i % 20),
                loyverse_receipt_id=f't-bulk-{i}')

        api_client.force_authenticate(director)
        with django_assert_max_num_queries(25):  # +12 constant aggregates for funnel + adoption (P4-10)
            assert api_client.get(URL).status_code == 200

    def test_second_call_served_from_cache(self, api_client, director,
                                           django_assert_num_queries):
        api_client.force_authenticate(director)
        assert api_client.get(URL).status_code == 200
        with django_assert_num_queries(0):
            assert api_client.get(URL).status_code == 200

    def test_reads_are_not_audit_logged(self, api_client, director):
        api_client.force_authenticate(director)
        before = AuditLog.objects.count()
        assert api_client.get(URL).status_code == 200
        assert AuditLog.objects.count() == before


class TestRangeParam:
    def test_seven_day_window(self, api_client, director):
        api_client.force_authenticate(director)
        data = api_client.get(URL, {'days': 7}).json()
        assert data['range_days'] == 7
        assert len(data['admissions']['series']) == 7
        assert len(data['payments']['series']) == 7
        assert len(data['cafeteria']['series']) == 7

    def test_unknown_values_fall_back_to_30(self, api_client, director):
        api_client.force_authenticate(director)
        for bad in ('999', 'abc', '-7'):
            data = api_client.get(URL, {'days': bad}).json()
            assert data['range_days'] == 30

    def test_ranges_are_cached_independently(self, api_client, director,
                                             django_assert_num_queries):
        api_client.force_authenticate(director)
        assert api_client.get(URL, {'days': 7}).status_code == 200
        assert api_client.get(URL, {'days': 90}).status_code == 200
        with django_assert_num_queries(0):
            assert api_client.get(URL, {'days': 7}).json()['range_days'] == 7
            assert api_client.get(URL, {'days': 90}).json()['range_days'] == 90


@pytest.mark.django_db
def test_funnel_and_adoption_counts(api_client, director):
    from decimal import Decimal

    from apps.accounts.factories import StudentProfileFactory
    from apps.admissions.models import PreRegistration
    from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction

    PreRegistration.objects.create(child_first_name='A', child_last_name='X', child_dob='2019-01-01', level='preescolar', grade_applying='K',
                                   parent_name='P', parent_email='a@x.mx', parent_phone='5', status=PreRegistration.Status.CONTACTED)
    PreRegistration.objects.create(child_first_name='B', child_last_name='X', child_dob='2019-01-01', level='preescolar', grade_applying='K',
                                   parent_name='P', parent_email='b@x.mx', parent_phone='5')
    s1, s2 = StudentProfileFactory(), StudentProfileFactory()
    CafeteriaBalance.objects.get_or_create(student=s1, defaults={'balance': Decimal('10')})
    CafeteriaBalance.objects.get_or_create(student=s2, defaults={'balance': Decimal('500')})
    CafeteriaTransaction.objects.create(student=s1, transaction_type=CafeteriaTransaction.TxType.PURCHASE, amount=Decimal('5'), loyverse_receipt_id='r1')
    api_client.force_authenticate(director)
    data = api_client.get(URL).data
    funnel = {f['step']: f['count'] for f in data['funnel']}
    assert funnel['pre_registro'] == 2 and funnel['contactado'] == 1
    ad = data['cafeteria']['adoption']
    assert ad['active_students'] == 2 and ad['with_wallet'] == 2 and ad['used_in_period'] == 1 and ad['low_balance'] == 1
    assert ad['wallet_rate'] == 1.0 and ad['usage_rate'] == 0.5


@pytest.mark.django_db
def test_funnel_is_one_nested_cohort(api_client, director):
    """QA 2026-11-24: every step counted another population, so rates passed
    100% («Inscripciones enviadas 2 · 200%», «Inscritos 4 · 200%»). Now each
    step is a subset of the previous one."""
    import datetime as dt

    from apps.admissions.models import PreRegistration, Registration
    from apps.bookings.models import AvailabilitySlot, Booking, VisitType

    def lead(email, **kw):
        return PreRegistration.objects.create(
            child_first_name='A', child_last_name='X', child_dob='2019-01-01', level='preescolar',
            grade_applying='K', parent_name='P', parent_email=email, parent_phone='5', **kw)

    slot = AvailabilitySlot.objects.create(visit_type=VisitType.INDIVIDUAL, date=dt.date(2026, 11, 20),
                                           start_time=dt.time(9), end_time=dt.time(10), capacity=9)
    lead('nuevo@x.mx')                                                     # only pre-registro
    lead('llamado@x.mx', status=PreRegistration.Status.CONTACTED)           # contacted
    visita = lead('visita@x.mx')
    Booking.objects.create(slot=slot, parent_name='P', parent_email='visita@x.mx', parent_phone='5',
                           pre_registration=visita)                         # booked
    fue = lead('fue@x.mx')
    Booking.objects.create(slot=slot, parent_name='P', parent_email='fue@x.mx', parent_phone='5',
                           pre_registration=fue, status=Booking.Status.ATTENDED)
    envio = lead('envio@x.mx')
    Registration.objects.create(pre_registration=envio, status=Registration.Status.SUBMITTED,
                                child_first_name='A', child_last_name='X')
    # The exam comes after the ficha (2026-12): accepted with a sent ficha.
    acepto = lead('acepto@x.mx', exam_result=PreRegistration.ExamResult.ACEPTADO)
    Registration.objects.create(pre_registration=acepto, status=Registration.Status.SUBMITTED,
                                child_first_name='A', child_last_name='X')
    # Accepted without a ficha does not count at «Exámenes aceptados» (subset kept).
    lead('sinficha@x.mx', status=PreRegistration.Status.CONTACTED,
         exam_result=PreRegistration.ExamResult.ACEPTADO)
    # Enrolled without a recorded visit (a family may skip it), with a
    # COMPLETE registration: counted once, at every step.
    inscrito = lead('inscrito@x.mx', status=PreRegistration.Status.ENROLLED)
    Registration.objects.create(pre_registration=inscrito, status=Registration.Status.COMPLETE,
                                child_first_name='A', child_last_name='X')
    Booking.objects.create(slot=slot, parent_name='Sin expediente', parent_email='z@x.mx',
                           parent_phone='5')                                # not in the cohort

    api_client.force_authenticate(director)
    counts = [f['count'] for f in api_client.get(URL).data['funnel']]
    #           pre  contactado  visita  asistio  inscripcion  examen  inscrito
    assert counts == [8, 7, 5, 4, 3, 2, 1]
    assert all(later <= earlier for earlier, later in zip(counts, counts[1:], strict=False))


@pytest.mark.django_db
def test_low_balance_uses_the_dashboard_rule(api_client, director):
    from decimal import Decimal

    from apps.accounts.factories import StudentProfileFactory
    from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction

    idle, buyer = StudentProfileFactory(), StudentProfileFactory()
    CafeteriaBalance.objects.create(student=idle, balance=Decimal('0'))     # never buys
    CafeteriaBalance.objects.create(student=buyer, balance=Decimal('5'))
    CafeteriaTransaction.objects.create(student=buyer, transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                                        amount=Decimal('5'), loyverse_receipt_id='qa-low-1')
    api_client.force_authenticate(director)
    assert api_client.get(URL).data['cafeteria']['adoption']['low_balance'] == 1
