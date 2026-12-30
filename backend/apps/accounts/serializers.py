from rest_framework import serializers

from .models import NotificationPreference, ParentProfile, StudentProfile, User


class NotificationPreferenceSerializer(serializers.ModelSerializer):
    class Meta:
        model = NotificationPreference
        fields = ['email_enabled', 'in_app_enabled', 'push_enabled',
                  'cat_cafeteria', 'cat_payment', 'cat_info', 'updated_at']
        read_only_fields = ['updated_at']


class UserSerializer(serializers.ModelSerializer):
    full_name = serializers.ReadOnlyField()
    has_usable_password = serializers.SerializerMethodField()
    notif_prefs = serializers.SerializerMethodField()

    class Meta:
        model = User
        fields = [
            'id', 'email', 'first_name', 'last_name', 'full_name', 'role',
            'avatar', 'whatsapp', 'has_usable_password', 'notif_prefs', 'last_login',
            # A temporary password is still in use: the SPA asks for a new one
            # before any portal page (apps/accounts/authentication.py).
            'password_change_required',
            # «Acceso total»: shows «Estado del sistema» on Inicio.
            'is_superuser',
        ]
        read_only_fields = ['id', 'email', 'role', 'has_usable_password', 'notif_prefs', 'last_login',
                            'password_change_required', 'is_superuser']

    def to_representation(self, instance):
        data = super().to_representation(instance)
        from apps.core.areas import AREAS, user_areas

        from .avatar import avatar_url
        data['avatar'] = avatar_url(instance)
        data['has_custom_avatar'] = bool(instance.avatar_file)
        # Console areas this account may use right now (every one for an
        # admin); the SPA only hides what the API already refuses.
        granted = user_areas(instance)
        data['staff_areas'] = [key for key in AREAS if key in granted]
        data['staff_title'] = instance.staff_title
        # The caller's own staff cafetería account (or null): the SPA shows
        # «Mi cafetería» from it. Direct-user views only (one query), like prefs.
        if self.context.get('include_prefs'):
            from .people import cafeteria_account_payload
            data['cafeteria_account'] = cafeteria_account_payload(instance)
        return data

    def validate_whatsapp(self, value):
        # Digits, +, spaces, dashes and parentheses, 10 to 15 digits; the number
        # already saved is accepted as it is (core.phones).
        from apps.core.phones import check_phone

        return check_phone(value, current=getattr(self.instance, 'whatsapp', None))

    def get_has_usable_password(self, obj):
        return obj.has_usable_password()

    def get_notif_prefs(self, obj):
        # ``for_user`` is a get_or_create (a write on a read path), so it is
        # gated: only direct-user views (/accounts/me/, login) pass
        # ``include_prefs``. Nested users (student rosters, balance lists) get
        # null and stay O(1) — the frontend only reads prefs from /me.
        if not self.context.get('include_prefs'):
            return None
        prefs = NotificationPreference.for_user(obj)
        return NotificationPreferenceSerializer(prefs).data


MEDICAL_FIELDS = ('blood_type', 'allergies', 'medical_notes')


class StudentProfileSerializer(serializers.ModelSerializer):
    user = UserSerializer(read_only=True)
    age = serializers.ReadOnlyField()
    loyverse_code = serializers.SerializerMethodField()
    archived_at = serializers.DateTimeField(source='user.archived_at', read_only=True)
    # Staff cafetería accounts (2026-11-18): ``tipo`` alumno|personal, and the
    # staff member's ``puesto`` (empty for pupils) with its label.
    puesto_label = serializers.CharField(source='get_puesto_display', read_only=True)
    # The inscripción the student came from (convert, P4-1): the file offers
    # «Ficha de inscripción» downloads when it is set. Read-only.
    registration = serializers.PrimaryKeyRelatedField(read_only=True)

    class Meta:
        model = StudentProfile
        fields = ['id', 'user', 'student_id', 'loyverse_code', 'grade', 'group', 'loyverse_id',
                  'tipo', 'puesto', 'puesto_label',
                  'enrollment_date', 'is_active', 'status', 'archived_at',
                  'birth_date', 'age', 'curp', 'emergency_name', 'emergency_phone', 'emergency_rel',
                  'blood_type', 'allergies', 'medical_notes', 'registration']

    def get_loyverse_code(self, obj):
        """The matrícula exactly as Loyverse spells it (``ci09932``), i.e. what
        the office sees on the POS and what the credencial barcode carries;
        ``student_id`` (the canonical digits) when no Loyverse card is bound.
        Same rule as ``MyCardsView``. List views ``select_related
        ('loyverse_profile')`` so this never adds a query per row."""
        profile = getattr(obj, 'loyverse_profile', None)
        if profile is not None and profile.customer_code:
            return profile.customer_code
        return obj.student_id

    def to_representation(self, instance):
        data = super().to_representation(instance)
        # Medical data only for admins and the student's own family (LFPDPPP);
        # rosters/lists pass include_medical=False and never carry it.
        if not self.context.get('include_medical'):
            for f in MEDICAL_FIELDS:
                data.pop(f, None)
        return data


class StudentRosterSerializer(StudentProfileSerializer):
    """Admin roster row: the profile plus the wallet balance the list annotates
    (``roster_queryset``), so the Saldo column and ``?ordering=balance`` cost no
    extra query. ``loyverse_missing_since`` flags a leaver: the customer is gone."""
    balance = serializers.DecimalField(max_digits=10, decimal_places=2, read_only=True,
                                       default=None)
    # Siblings group (accounts.Family), joined by ``roster_queryset``.
    family = serializers.SerializerMethodField()

    class Meta(StudentProfileSerializer.Meta):
        fields = StudentProfileSerializer.Meta.fields + ['balance', 'loyverse_missing_since', 'family']

    def get_family(self, obj):
        if not obj.family_id:
            return None
        return {'id': obj.family_id, 'name': obj.family.name}


class ParentProfileSerializer(serializers.ModelSerializer):
    user = UserSerializer(read_only=True)
    # A parent's children come via the reverse of StudentProfile.parents (related_name='children').
    students = StudentProfileSerializer(many=True, read_only=True, source='user.children')

    class Meta:
        model = ParentProfile
        fields = ['id', 'user', 'phone', 'relationship', 'students']
