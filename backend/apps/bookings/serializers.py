import datetime

from rest_framework import serializers

from .models import AvailabilitySlot, Booking, VisitType


class AvailabilitySlotSerializer(serializers.ModelSerializer):
    """Public read view of an open slot (used by the picker)."""
    spots_remaining = serializers.IntegerField(read_only=True)
    is_full         = serializers.BooleanField(read_only=True)

    class Meta:
        model = AvailabilitySlot
        fields = [
            'id', 'visit_type', 'title', 'date', 'start_time', 'end_time',
            'capacity', 'location', 'spots_remaining', 'is_full',
        ]


class AdminSlotSerializer(serializers.ModelSerializer):
    """Admin management view of a slot: capacity/location/title/is_active are
    editable; the identity fields (visit_type/date/times) are read-only so an
    edit can't silently move a slot that families already booked."""
    booked_count    = serializers.IntegerField(read_only=True)
    spots_remaining = serializers.IntegerField(read_only=True)
    is_full         = serializers.BooleanField(read_only=True)

    class Meta:
        model = AvailabilitySlot
        fields = [
            'id', 'visit_type', 'title', 'date', 'start_time', 'end_time',
            'capacity', 'location', 'is_active',
            'booked_count', 'spots_remaining', 'is_full',
        ]
        read_only_fields = ['id', 'visit_type', 'date', 'start_time', 'end_time',
                            'booked_count', 'spots_remaining', 'is_full']

    def validate_capacity(self, value):
        # On edit, capacity can't drop below what's already booked.
        if self.instance and value < self.instance.booked_count:
            raise serializers.ValidationError(
                f'La capacidad no puede ser menor que las '
                f'{self.instance.booked_count} reservas ya registradas.')
        return value


class OpenClassEventSerializer(serializers.ModelSerializer):
    """Open-class ("Puertas Abiertas") slot mapped to the public event shape.

    Serves the HomePage banner + OpenSchoolPage from the unified bookings model
    while staying backward-compatible with the old ``OpenSchoolEvent`` payload
    (``date`` is a combined datetime; ``title`` falls back to "Puertas Abiertas").
    """
    date            = serializers.SerializerMethodField()
    title           = serializers.SerializerMethodField()
    description     = serializers.SerializerMethodField()
    max_capacity    = serializers.IntegerField(source='capacity', read_only=True)
    spots_remaining = serializers.IntegerField(read_only=True)
    is_active       = serializers.SerializerMethodField()

    class Meta:
        model = AvailabilitySlot
        fields = [
            'id', 'date', 'title', 'description', 'location',
            'max_capacity', 'spots_remaining', 'is_active',
        ]

    def get_date(self, obj):
        # Combine date + start time so the frontend can render a full datetime.
        return datetime.datetime.combine(obj.date, obj.start_time).isoformat()

    def get_title(self, obj):
        return obj.title or 'Puertas Abiertas'

    def get_description(self, obj):
        return (
            f'Horario: {obj.start_time:%H:%M} - {obj.end_time:%H:%M}'
        )

    def get_is_active(self, obj):
        return bool(obj.is_active and not obj.is_full)


class BookingSerializer(serializers.ModelSerializer):
    """Read view of a booking, with denormalised slot details for confirmations."""
    slot_date       = serializers.DateField(source='slot.date', read_only=True)
    slot_start_time = serializers.TimeField(source='slot.start_time', read_only=True)
    slot_end_time   = serializers.TimeField(source='slot.end_time', read_only=True)
    slot_location   = serializers.CharField(source='slot.location', read_only=True)
    visit_type      = serializers.CharField(source='slot.visit_type', read_only=True)

    class Meta:
        model = Booking
        fields = [
            'id', 'slot', 'visit_type',
            'slot_date', 'slot_start_time', 'slot_end_time', 'slot_location',
            'parent_name', 'parent_email', 'parent_phone',
            'child_name', 'child_grade', 'child_dob', 'num_attendees',
            'status', 'source', 'confirmation_sent', 'created_at',
            'outcome', 'outcome_note', 'notes',
        ]
        read_only_fields = ['id', 'status', 'source', 'confirmation_sent', 'created_at', 'outcome', 'outcome_note', 'notes']


class AdminBookingSerializer(BookingSerializer):
    """The console's view of a booking: plus the admissions case it belongs to
    («Pasar a Admisiones» / «Ver expediente», owner 2026-11-26). Kept out of the
    public responses: a family's booking answer never names a case. The list
    selects ``pre_registration`` with the slot, so this adds no query per row."""
    admissions_case = serializers.SerializerMethodField()

    class Meta(BookingSerializer.Meta):
        fields = [*BookingSerializer.Meta.fields, 'admissions_case']

    def get_admissions_case(self, obj):
        lead = obj.pre_registration if obj.pre_registration_id else None
        if lead is None:
            return None
        from apps.admissions.process import stage_label

        return {'id': lead.pk, 'stage': lead.stage, 'stage_label': stage_label(lead.stage)}


# Owner points A1/A2 (2026-12-01): admissions must know who is coming and for
# which grade; Maternal and Preescolar also need the birth date.
MSG_CHILD_NAME = 'Escriba el nombre del alumno.'
MSG_CHILD_GRADE = 'Elija el grado de interés.'
MSG_CHILD_GRADE_LIST = 'Elija un grado de la lista.'
MSG_CHILD_DOB = 'Escriba la fecha de nacimiento del alumno.'


def grade_needs_birth_date(grade: str) -> bool:
    """Maternal and 1° a 3° de Preescolar (the grades with a minimum age)."""
    from apps.admissions.ficha_schema import GRADE_LEVEL

    return GRADE_LEVEL.get(grade) == 'preescolar'


class _BlankableDateField(serializers.DateField):
    """A date the form may leave empty ("" or null → None)."""

    def __init__(self, **kwargs):
        kwargs.setdefault('required', False)
        kwargs.setdefault('allow_null', True)
        super().__init__(**kwargs)

    def to_internal_value(self, value):
        if value in ('', None):
            return None
        return super().to_internal_value(value)


class BookingCreateSerializer(serializers.ModelSerializer):
    """Public booking payload. Capacity is enforced in the view under a lock.

    The child's name and grade are required, and the grade is stored in its
    canonical form («4° Primaria»): a value of the list, or a text the
    admissions normaliser reads («4 PRIM») from an older page. Maternal and
    Preescolar also require the birth date; the age note it feeds is only
    information and never blocks the booking."""
    slot = serializers.PrimaryKeyRelatedField(
        queryset=AvailabilitySlot.objects.filter(is_active=True)
    )
    child_name = serializers.CharField(
        max_length=200,
        error_messages={'required': MSG_CHILD_NAME, 'blank': MSG_CHILD_NAME, 'null': MSG_CHILD_NAME},
    )
    child_grade = serializers.CharField(
        max_length=50,
        error_messages={'required': MSG_CHILD_GRADE, 'blank': MSG_CHILD_GRADE, 'null': MSG_CHILD_GRADE},
    )
    child_dob = _BlankableDateField()

    class Meta:
        model = Booking
        fields = [
            'slot', 'parent_name', 'parent_email', 'parent_phone',
            'child_name', 'child_grade', 'child_dob', 'num_attendees',
        ]

    def validate_child_name(self, value):
        value = ' '.join(value.split())
        if not value:
            raise serializers.ValidationError(MSG_CHILD_NAME)
        return value

    def validate_child_grade(self, value):
        from apps.admissions.ficha_schema import GRADE_LEVEL, normalize_grade

        value = ' '.join(value.split())
        grade = value if value in GRADE_LEVEL else normalize_grade(value)
        if not grade:
            raise serializers.ValidationError(MSG_CHILD_GRADE_LIST)
        return grade

    def validate_child_dob(self, value):
        if value is not None:
            from apps.admissions.serializers import _validate_child_dob

            _validate_child_dob(value)
        return value

    def validate(self, attrs):
        grade = attrs.get('child_grade') or ''
        if grade_needs_birth_date(grade):
            if not attrs.get('child_dob'):
                raise serializers.ValidationError({'child_dob': [MSG_CHILD_DOB]})
        else:
            # Asked only for Maternal and Preescolar: nothing else is kept.
            attrs['child_dob'] = None
        return attrs

    def validate_num_attendees(self, value):
        if value < 1:
            raise serializers.ValidationError('Debe haber al menos un asistente.')
        return value

    def validate_parent_phone(self, value):
        # Required by the model; digits, +, spaces, dashes and parentheses,
        # 10 to 15 digits (core.phones). A new booking has no stored value.
        from apps.core.phones import check_phone

        return check_phone(value)


class SlotGeneratorSerializer(serializers.Serializer):
    """Admin bulk/recurring slot generator input.

    Produces individual slots for every ``weekday`` between ``start_date`` and
    ``end_date``, stepping from ``window_start`` to ``window_end`` in
    ``interval_minutes`` increments.
    """
    visit_type       = serializers.ChoiceField(choices=VisitType.choices, default=VisitType.INDIVIDUAL)
    title            = serializers.CharField(max_length=200, required=False, allow_blank=True, default='')
    start_date       = serializers.DateField()
    end_date         = serializers.DateField()
    weekdays         = serializers.ListField(
        child=serializers.IntegerField(min_value=0, max_value=6),
        allow_empty=False,
        # JS getDay() convention, matching the frontend day-picker; the view
        # converts each date to this scheme before comparing.
        help_text='0=Domingo, 1=Lunes … 6=Sábado (JS getDay)',
    )
    window_start     = serializers.TimeField()
    window_end       = serializers.TimeField()
    interval_minutes = serializers.IntegerField(min_value=5, max_value=480, default=30)
    capacity         = serializers.IntegerField(min_value=1, default=1)
    location         = serializers.CharField(max_length=200, required=False, default='Campus Interlaken')

    def validate(self, data):
        if data['end_date'] < data['start_date']:
            raise serializers.ValidationError('La fecha final no puede ser anterior a la inicial.')
        if data['window_end'] <= data['window_start']:
            raise serializers.ValidationError('La hora de fin debe ser posterior a la de inicio.')
        # Open-class events need a public name on /puertas-abiertas.
        if data['visit_type'] == VisitType.OPEN_CLASS and not (data.get('title') or '').strip():
            data['title'] = 'Puertas Abiertas'
        if data['visit_type'] == VisitType.INDIVIDUAL:
            data['title'] = (data.get('title') or '').strip()
        return data
