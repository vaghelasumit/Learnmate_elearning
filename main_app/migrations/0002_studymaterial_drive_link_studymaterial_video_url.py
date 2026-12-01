from django.db import migrations, models

class Migration(migrations.Migration):

    dependencies = [
        ('main_app', '0001_initial'),
    ]

    operations = [
        migrations.AddField(
            model_name='studymaterial',
            name='drive_link',
            field=models.URLField(blank=True, help_text='Google Drive link for notes/PDFs', max_length=500, null=True),
        ),
        migrations.AddField(
            model_name='studymaterial',
            name='video_url',
            field=models.URLField(blank=True, help_text='YouTube or Video Lecture URL', max_length=500, null=True),
        ),
    ]
