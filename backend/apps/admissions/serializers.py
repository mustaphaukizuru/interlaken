from datetime import timedelta

from django.urls import reverse
from django.utils import timezone
from rest_framework import serializers

from .models import (  # noqa: F401 (re-exported)
    PreRegistration,
    Registration,
    RegistrationDocument,
    current_school_cycle,
)

MSG_CHILD_DOB = 'Revise la fecha de nacimiento del alumno'
MSG_CHILD_DOB_FUTURE = f'{MSG_CHILD_DOB}: no puede ser posterior a hoy.'
MSG_CHILD_DOB_TOO_OLD = f'{MSG_CHILD_DOB}: indica que tiene más de 25 años.'


def _validate_child_dob(value):
    """A child's date of birth can't be in the future, and a school applicant
    isn't plausibly older than ~25 years — both public forms accepted anything.
    Worded as a request to check it (owner points Q10, 2026-12-01)."""
    today = timezone.localdate()
    if value > today:
        raise serializers.ValidationError(MSG_CHILD_DOB_FUTURE)
    if value < today - timedelta(days=365 * 25):
        raise serializers.ValidationError(MSG_CHILD_DOB_TOO_OLD)
    return value


def child_full_name(obj) -> str:
    """The applicant's display name. Three serializers here (and one view) each
    inlined this join; a change to name formatting has to land in one place."""
    return f'{obj.child_first_name} {obj.child_last_name}'.strip()


class PreRegistrationSerializer(serializers.ModelSerializer):
    class Meta:
        model = PreRegistration
        fields = [
            'id', 'child_first_name', 'child_last_name', 'child_dob',
            'level', 'grade_applying', 'cycle',
            'parent_name', 'parent_email', 'parent_phone', 'relationship',
            'referral_source', 'message', 'wants_visit', 'created_at',
        ]
        read_only_fields = ['id', 'created_at']


class PublicPreRegistrationSerializer(serializers.Serializer):
    """Write serializer for the PUBLIC pre-registro form.

    Keeps the public contract stable and decoupled from the internal model:
    accepts a single `child_name`, `email`/`phone`, a grade string and
    `how_did_you_hear`, then maps them to the model — splitting the name,
    deriving `level` from the grade, and stamping the running cycle.
    """
    child_name       = serializers.CharField(max_length=200)
    child_dob        = serializers.DateField(validators=[_validate_child_dob])
    grade_applying   = serializers.CharField(max_length=30)
    parent_name      = serializers.CharField(max_length=200)
    email            = serializers.EmailField()
    phone            = serializers.CharField(max_length=20)
    how_did_you_hear = serializers.CharField(max_length=100, required=False, allow_blank=True, default='')
    # Bounded like the contact form (QA sweep 2026-11-24): it is copied into the
    # office e-mail.
    message          = serializers.CharField(max_length=5000, required=False, allow_blank=True,
                                             default='')
    wants_visit      = serializers.BooleanField(required=False, default=False)

    def validate_child_name(self, value):
        # Split into first name / last names, each a 100-character column: a
        # longer part reached the database (500 on PostgreSQL).
        parts = value.split()
        if parts and (len(parts[0]) > 100 or len(' '.join(parts[1:])) > 100):
            raise serializers.ValidationError(
                'El nombre y los apellidos admiten como máximo 100 caracteres cada uno.')
        return value

    def validate_phone(self, value):
        # Digits, +, spaces, dashes and parentheses, 10 to 15 digits (core.phones).
        from apps.core.phones import check_phone

        return check_phone(value)

    def validate(self, attrs):
        # Minimum age for Maternal and Preescolar (owner points C3): strict here.
        from .eligibility import eligibility_error

        err = eligibility_error(attrs.get('child_dob'), attrs.get('grade_applying', ''))
        if err:
            raise serializers.ValidationError({'grade_applying': err})
        return attrs

    _LEVEL_KEYWORDS = (
        ('preescolar', PreRegistration.Level.PRESCHOOL),
        ('primaria',   PreRegistration.Level.PRIMARY),
        ('secundaria', PreRegistration.Level.SECONDARY),
    )

    def _derive_level(self, grade: str) -> str:
        g = (grade or '').lower()
        for keyword, level in self._LEVEL_KEYWORDS:
            if keyword in g:
                return level
        return PreRegistration.Level.PRIMARY  # safe fallback; admin can correct

    def create(self, validated):
        name = validated['child_name'].strip()
        parts = name.split()
        first = parts[0] if parts else name
        last = ' '.join(parts[1:]) if len(parts) > 1 else ''
        return PreRegistration.objects.create(
            child_first_name=first,
            child_last_name=last,
            child_dob=validated['child_dob'],
            level=self._derive_level(validated['grade_applying']),
            grade_applying=validated['grade_applying'],
            cycle=current_school_cycle(),
            parent_name=validated['parent_name'],
            parent_email=validated['email'],
            parent_phone=validated['phone'],
            referral_source=validated.get('how_did_you_hear', ''),
            message=validated.get('message', ''),
            wants_visit=validated.get('wants_visit', False),
        )

    def to_representation(self, instance):
        return {'id': instance.id, 'status': instance.status,
                'created_at': instance.created_at}


class PreRegistrationAdminSerializer(serializers.ModelSerializer):
    """Read-only list shape for the admin Admisiones console."""
    child_name = serializers.SerializerMethodField()

    class Meta:
        model = PreRegistration
        fields = [
            'id', 'child_name', 'child_dob', 'level', 'grade_applying', 'cycle',
            'parent_name', 'parent_email', 'parent_phone',
            'referral_source', 'wants_visit',
            'status', 'notes', 'created_at', 'updated_at',
        ]

    def get_child_name(self, obj):
        return child_full_name(obj)


class PreRegistrationStatusSerializer(serializers.ModelSerializer):
    """Admin write: move a pre-registration through the pipeline + jot notes."""
    class Meta:
        model = PreRegistration
        fields = ['id', 'status', 'notes']


class RegistrationDocumentSerializer(serializers.ModelSerializer):
    # Authenticated download path (never the raw /media/ URL, which prod does
    # not serve). The client fetches this with auth and saves the blob.
    download_url = serializers.SerializerMethodField()

    class Meta:
        model = RegistrationDocument
        fields = ['id', 'doc_type', 'filename', 'file_size', 'uploaded_at',
                  'is_verified', 'status', 'review_note', 'download_url']
        read_only_fields = ['id', 'uploaded_at', 'is_verified', 'download_url']

    def get_download_url(self, obj):
        return reverse('document-download', args=[obj.id])


class DocumentVerifySerializer(serializers.ModelSerializer):
    """Admin write: approve / reject (with note) or un-verify a document.

    Accepts the legacy ``is_verified`` boolean or the richer ``status`` +
    ``review_note``; both stay coherent.
    """
    class Meta:
        model = RegistrationDocument
        fields = ['id', 'is_verified', 'status', 'review_note']
        extra_kwargs = {'is_verified': {'required': False}, 'status': {'required': False},
                        'review_note': {'required': False}}

    def validate(self, attrs):
        # A rejection tells the family what to fix (Fase 4 checklist): never without a reason.
        note = (attrs.get('review_note') or '').strip()
        if attrs.get('status') == RegistrationDocument.Review.REJECTED and not note:
            raise serializers.ValidationError({'review_note': ['Escriba el motivo del rechazo.']})
        return attrs

    def update(self, instance, validated):
        status_ = validated.get('status')
        if status_ is None and 'is_verified' in validated:
            status_ = (RegistrationDocument.Review.APPROVED if validated['is_verified']
                       else RegistrationDocument.Review.PENDING)
        if status_ is not None:
            instance.status = status_
            instance.is_verified = status_ == RegistrationDocument.Review.APPROVED
        if 'review_note' in validated:
            instance.review_note = validated['review_note'][:300]
        instance.save(update_fields=['status', 'is_verified', 'review_note'])
        return instance


class RegistrationAdminListSerializer(serializers.ModelSerializer):
    """Light list shape for the admin Inscripciones console.

    Deliberately excludes the encrypted medical fields — the list never needs to
    decrypt them, and they stay gated behind the detail view + consent check.
    """
    child_name  = serializers.SerializerMethodField()
    doc_count   = serializers.SerializerMethodField()
    doc_verified = serializers.SerializerMethodField()

    class Meta:
        model = Registration
        fields = [
            'id', 'child_name', 'level', 'grade_applying', 'cycle',
            'parent1_name', 'parent1_email', 'parent1_phone',
            'parent2_email', 'child_curp',
            'status', 'submitted_at', 'created_at', 'updated_at', 'doc_count', 'doc_verified',
            # The case (Expediente) the ficha belongs to: the row links to it.
            'pre_registration',
        ]

    def get_child_name(self, obj):
        return child_full_name(obj)

    def get_doc_count(self, obj):
        # len() over the prefetched list; .count() issued a fresh COUNT per row.
        return len(obj.documents.all())

    def get_doc_verified(self, obj):
        return sum(1 for d in obj.documents.all() if d.is_verified)


class RegistrationStatusSerializer(serializers.ModelSerializer):
    """Admin write: move a registration through review (approve/reject) + notes."""
    class Meta:
        model = Registration
        fields = ['id', 'status', 'admin_notes']


class RegistrationParentStatusSerializer(serializers.ModelSerializer):
    """Read-only status card for a parent viewing their own applications.

    Deliberately excludes medical/PII beyond what they already submitted as tutor.
    """
    child_name = serializers.SerializerMethodField()
    status_label = serializers.CharField(source='get_status_display', read_only=True)

    class Meta:
        model = Registration
        fields = [
            'id', 'child_name', 'grade_applying', 'cycle',
            'status', 'status_label', 'submitted_at', 'created_at', 'updated_at',
        ]

    def get_child_name(self, obj):
        return child_full_name(obj)


MEDICAL_FIELDS = ('blood_type', 'allergies', 'medical_notes', 'estatura', 'peso')


class RegistrationSerializer(serializers.ModelSerializer):
    documents = RegistrationDocumentSerializer(many=True, read_only=True)
    privacy_notice_version_label = serializers.SerializerMethodField()

    class Meta:
        model = Registration
        fields = [
            'id', 'child_first_name', 'child_last_name', 'child_dob',
            'child_curp', 'child_nationality', 'level', 'grade_applying', 'cycle',
            'parent1_name', 'parent1_email', 'parent1_phone', 'parent1_occupation',
            'parent2_name', 'parent2_email', 'parent2_phone',
            'emergency_name', 'emergency_phone', 'emergency_rel',
            'blood_type', 'allergies', 'medical_notes', 'estatura', 'peso',
            'consent_photos_media', 'consent_medical_data',
            'privacy_accepted_at', 'privacy_notice_version_label',
            'status', 'submitted_at', 'created_at', 'documents',
        ]
        read_only_fields = [
            'id', 'status', 'submitted_at', 'created_at', 'documents',
            'privacy_accepted_at', 'privacy_notice_version_label',
        ]
        # The column is nullable since the ficha (its public start comes before
        # the birth date); the old wizard's contract stays: required on create,
        # never nulled by a PATCH.
        extra_kwargs = {'child_dob': {'required': True, 'allow_null': False}}

    def get_privacy_notice_version_label(self, obj):
        ver = obj.privacy_notice_version
        if ver is None:
            return ''
        return getattr(ver, 'version', None) or str(ver)

    def validate_child_dob(self, value):
        return _validate_child_dob(value)

    def _can_read_medical(self, instance) -> bool:
        """Medical fields are readable only by the owning applicant (valid session)
        or by staff/admin AND only when MEDICAL_DATA consent is present (B4)."""
        request = self.context.get('request')
        if request is None:
            return False
        user = getattr(request, 'user', None)
        if user is not None and user.is_authenticated and (
                user.is_staff or getattr(user, 'role', '') == 'admin'):
            return bool(instance.consent_medical_data)
        # Non-staff callers reach a registration only with a valid session token.
        from .tokens import session_valid
        token = request.headers.get('X-Session-Token') or request.data.get('session_token', '')
        return session_valid(instance, token)

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if not self._can_read_medical(instance):
            for field in MEDICAL_FIELDS:
                if field in data:
                    data[field] = None
        return data
