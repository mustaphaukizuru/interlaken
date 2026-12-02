import pytest
from django.core import mail
from django.core.files.base import ContentFile
from django.urls import reverse

from apps.accounts.models import StudentProfile, User
from apps.admissions.models import Registration, RegistrationDocument
from apps.content.models import SiteSettings

BASE = {
    'child_first_name': 'Ana', 'child_last_name': 'López', 'child_dob': '2018-05-01', 'level': 'primaria', 'grade_applying': '1° Primaria',
    'parent1_name': 'María López', 'parent1_email': 'maria@test.mx', 'parent1_phone': '5512345678',
    'parent2_name': 'Juan Pérez', 'parent2_email': 'juan@test.mx', 'parent2_phone': '5587654321',
    'emergency_name': 'Tía', 'emergency_phone': '5500000000',
}


@pytest.fixture
def reg(db):
    r = Registration.objects.create(**BASE, status=Registration.Status.SUBMITTED, allergies='Nuez')
    d = RegistrationDocument(registration=r, doc_type=RegistrationDocument.DocType.BIRTH_CERT, filename='acta.pdf', is_verified=True)
    d.file.save('acta.pdf', ContentFile(b'x'), save=False)
    d.save()
    return r


@pytest.mark.django_db
def test_pipeline_columns_and_checklist(admin_client, reg, settings, tmp_path):
    settings.MEDIA_ROOT = str(tmp_path)
    r = admin_client.get(reverse('admissions-pipeline'))
    assert r.status_code == 200
    col = next(c for c in r.data['columns'] if c['status'] == 'submitted')
    card = col['cards'][0]
    # Fase 4: primaria asks for 10 documents plus the ficha (sent: it counts).
    assert card['child_name'] == 'Ana López' and card['docs_verified'] == 2 and card['docs_required'] == 11
    assert 'CURP del alumno' in card['missing'] and 'Acta de nacimiento' not in card['missing']
    assert '{missing_list}' in r.data['templates']['missing_docs']


@pytest.mark.django_db
def test_request_docs_uses_editable_template(admin_client, reg, settings):
    settings.EMAIL_BACKEND = 'django.core.mail.backends.locmem.EmailBackend'
    bad = admin_client.patch(reverse('admissions-templates'), {'missing_docs': 'Hola {nope}'}, format='json')
    assert bad.status_code == 400
    ok = admin_client.patch(reverse('admissions-templates'), {'missing_docs': 'Estimado {parent_name}, falta:\n{missing_list}\nSuba en {upload_url}'}, format='json')
    assert ok.status_code == 200 and SiteSettings.load().tpl_missing_docs.startswith('Estimado')
    # The checklist's «Recordatorio de faltantes» (the old request-docs endpoint is gone).
    r = admin_client.post(reverse('register-checklist-reminder', args=[reg.pk]), {'channel': 'email'}, format='json')
    assert r.status_code == 200 and r.data['sent_to'] == 'maria@test.mx'
    body = mail.outbox[-1].body
    assert body.startswith('Estimado María López') and '• CURP del alumno' in body
    # The link must be redeemable: rid + a fresh invite, never the persistent access_token UUID.
    assert f'/inscripcion/documentos?rid={reg.pk}&token=' in body and str(reg.access_token) not in body
    reg.refresh_from_db()
    assert reg.invite_token_hash and reg.invite_used_at is None


@pytest.mark.django_db
def test_convert_creates_student_and_family(admin_client, reg, parent_user):
    url = reverse('register-convert', args=[reg.pk])
    assert admin_client.post(url, {}, format='json').status_code == 400  # still submitted
    reg.status = Registration.Status.APPROVED
    reg.save()
    # parent2 already has an account → linked, no password generated
    parent_user.email = 'juan@test.mx'
    parent_user.save()
    r = admin_client.post(url, {'group': 'A'}, format='json')
    assert r.status_code == 201, r.data
    sp = StudentProfile.objects.get(pk=r.data['student'])
    assert sp.grade == '1° Primaria' and sp.group == 'A' and sp.allergies == 'Nuez' and sp.registration_id == reg.pk
    assert sp.user.role == 'student' and sp.user.email.startswith(sp.student_id.lower())
    guardians = set(sp.parents.values_list('email', flat=True))
    assert {'maria@test.mx', 'juan@test.mx'} <= guardians
    maria = User.objects.get(email='maria@test.mx')
    cred = {c['email']: c for c in r.data['credentials']}
    assert cred['maria@test.mx']['password'] and maria.check_password(cred['maria@test.mx']['password'])
    assert cred['juan@test.mx']['password'] is None
    # The generated password is temporary: María creates her own at the first
    # sign-in; Juan kept the account (and password) he already had.
    assert maria.password_change_required is True
    parent_user.refresh_from_db()
    assert parent_user.password_change_required is False
    reg.refresh_from_db()
    assert reg.status == 'complete'
    again = admin_client.post(url, {}, format='json')
    assert again.status_code == 200 and again.data['already'] is True


@pytest.mark.django_db
def test_convert_requires_approved_not_reviewing(admin_client, reg):
    reg.status = Registration.Status.REVIEWING
    reg.save()
    r = admin_client.post(reverse('register-convert', args=[reg.pk]), {}, format='json')
    assert r.status_code == 400 and 'Apruebe' in r.data['detail']
    assert not StudentProfile.objects.filter(registration=reg).exists()


@pytest.mark.django_db
@pytest.mark.parametrize('role', ['staff', 'admin', 'student'])
def test_convert_never_links_non_family_accounts(admin_client, reg, role):
    other = User.objects.create_user(email='juan@test.mx', password='x-pass-1234', first_name='Juan', role=role)
    reg.status = Registration.Status.APPROVED
    reg.save()
    r = admin_client.post(reverse('register-convert', args=[reg.pk]), {}, format='json')
    assert r.status_code == 201, r.data
    sp = StudentProfile.objects.get(pk=r.data['student'])
    assert not sp.parents.filter(pk=other.pk).exists()
    assert [u['email'] for u in r.data['unlinked']] == ['juan@test.mx']
    assert 'juan@test.mx' not in {c['email'] for c in r.data['credentials']}
    # parent1 (no account yet) still gets a family login
    assert sp.parents.filter(email='maria@test.mx', role='parent').exists()


@pytest.mark.django_db
def test_convert_integrity_race_is_409_and_rolls_back(admin_client, reg):
    reg.status = Registration.Status.APPROVED
    reg.save()
    # Something else already owns the student login email the convert will create.
    User.objects.create_user(email='269999@alumnos.interlaken.edu.mx', password=None, first_name='X', role='student')
    r = admin_client.post(reverse('register-convert', args=[reg.pk]), {'student_id': '269999'}, format='json')
    assert r.status_code == 409
    reg.refresh_from_db()
    assert reg.status == 'approved' and not StudentProfile.objects.filter(registration=reg).exists()
    assert not User.objects.filter(email='maria@test.mx').exists()
