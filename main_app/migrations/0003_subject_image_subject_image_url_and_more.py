from django.db import migrations, models

class Migration(migrations.Migration):

    dependencies = [
        ('main_app', '0002_studymaterial_drive_link_studymaterial_video_url'),
    ]

    operations = [
        migrations.AddField(
            model_name='subject',
            name='image',
            field=models.ImageField(blank=True, help_text='Upload subject cover image', null=True, upload_to='subjects/'),
        ),
        migrations.AddField(
            model_name='subject',
            name='image_url',
            field=models.URLField(blank=True, help_text='Or paste direct web image URL', max_length=500, null=True),
        ),
        migrations.AlterField(
            model_name='studymaterial',
            name='material_type',
            field=models.CharField(choices=[('notes', 'Study Notes / Text'), ('pdf', 'PDF Document'), ('ppt', 'Presentation (PPT)'), ('video', 'Video Lecture / Link')], default='notes', max_length=20),
        ),
    ]
