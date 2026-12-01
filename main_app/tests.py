import json
from django.test import TestCase, Client
from django.urls import reverse
from django.contrib.auth.models import User

from .models import (
    UserProfile, Subject, Quiz, QuizQuestion,
    QuizAttempt, QuizAnswer, QuizResult,
    QuizSecuritySettings, QuizViolationLog, Revision
)


class QuizSecuritySystemTests(TestCase):
    def setUp(self):
        self.admin_user = User.objects.create_user(
            username='admin_test',
            email='admin_test@example.com',
            password='password123',
            is_staff=True,
            is_superuser=True,
            first_name='Admin Test'
        )
        UserProfile.objects.create(user=self.admin_user, role='admin')

        self.student_a = User.objects.create_user(
            username='student_a',
            email='student_a@example.com',
            password='password123',
            first_name='Student A'
        )
        UserProfile.objects.create(user=self.student_a, role='student')

        self.student_b = User.objects.create_user(
            username='student_b',
            email='student_b@example.com',
            password='password123',
            first_name='Student B'
        )
        UserProfile.objects.create(user=self.student_b, role='student')

        self.subject = Subject.objects.create(
            subject_name='Cybersecurity Basics',
            description='Test Subject',
            created_by=self.admin_user
        )
        self.quiz = Quiz.objects.create(
            subject=self.subject,
            quiz_title='Security Assessment',
            total_questions=2,
            passing_marks=1,
            created_by=self.admin_user
        )
        self.q1 = QuizQuestion.objects.create(
            quiz=self.quiz,
            question_text='Which protocol encrypts web traffic?',
            option_a='HTTP',
            option_b='HTTPS',
            option_c='FTP',
            option_d='Telnet',
            correct_answer='B',
            explanation='SECRET_EXPLANATION_Q1_DO_NOT_LEAK'
        )
        self.q2 = QuizQuestion.objects.create(
            quiz=self.quiz,
            question_text='What does CSRF stand for?',
            option_a='Cross-Site Request Forgery',
            option_b='Client Side Response File',
            option_c='Central System Root Firewall',
            option_d='None of the above',
            correct_answer='A',
            explanation='SECRET_EXPLANATION_Q2_DO_NOT_LEAK'
        )
        self.settings_obj = QuizSecuritySettings.get_settings()

    def test_take_quiz_does_not_leak_correct_answers_or_explanations(self):
        self.client.force_login(self.student_a)
        resp = self.client.get(reverse('take_quiz', args=[self.quiz.quiz_id]))
        self.assertEqual(resp.status_code, 200)
        html = resp.content.decode('utf-8')
        self.assertNotIn('SECRET_EXPLANATION_Q1_DO_NOT_LEAK', html)
        self.assertNotIn('SECRET_EXPLANATION_Q2_DO_NOT_LEAK', html)
        self.assertNotIn('correct_answer', html)
        self.assertContains(resp, 'quiz-security-gate')
        self.assertContains(resp, 'quiz_security.js')

    def test_autosave_answer_persists_and_restores_on_refresh(self):
        self.client.force_login(self.student_a)
        take_url = reverse('take_quiz', args=[self.quiz.quiz_id])
        resp1 = self.client.get(take_url)
        self.assertEqual(resp1.status_code, 200)

        attempt = QuizAttempt.objects.get(student=self.student_a, quiz=self.quiz)
        self.assertEqual(attempt.status, 'In Progress')
        self.assertIsNotNone(attempt.start_time)
        self.assertFalse(attempt.is_locked)

        autosave_url = reverse('autosave_quiz_answer', args=[self.quiz.quiz_id])
        save_resp = self.client.post(
            autosave_url,
            data=json.dumps({
                'attempt_id': attempt.attempt_id,
                'question_id': self.q1.question_id,
                'selected_answer': 'B',
            }),
            content_type='application/json'
        )
        self.assertEqual(save_resp.status_code, 200)
        payload = save_resp.json()
        self.assertEqual(payload['status'], 'saved')
        self.assertNotIn('is_correct', payload)
        self.assertNotIn('correct_answer', payload)

        # Refreshing take_quiz reuses the same attempt and pre-checks Option B
        resp2 = self.client.get(take_url)
        self.assertEqual(resp2.status_code, 200)
        self.assertEqual(QuizAttempt.objects.filter(student=self.student_a, quiz=self.quiz).count(), 1)
        html2 = resp2.content.decode('utf-8')
        self.assertIn(f'name="question_{self.q1.question_id}" value="B" class="form-check-input me-2" checked', html2)

    def test_invalid_option_rejected_on_autosave(self):
        self.client.force_login(self.student_a)
        self.client.get(reverse('take_quiz', args=[self.quiz.quiz_id]))
        attempt = QuizAttempt.objects.get(student=self.student_a, quiz=self.quiz)

        resp = self.client.post(
            reverse('autosave_quiz_answer', args=[self.quiz.quiz_id]),
            data=json.dumps({
                'attempt_id': attempt.attempt_id,
                'question_id': self.q1.question_id,
                'selected_answer': 'Z',
            }),
            content_type='application/json'
        )
        self.assertEqual(resp.status_code, 400)

    def test_secure_submission_locks_answers_and_prevents_duplicates(self):
        self.client.force_login(self.student_a)
        self.client.get(reverse('take_quiz', args=[self.quiz.quiz_id]))
        attempt = QuizAttempt.objects.get(student=self.student_a, quiz=self.quiz)

        # Auto-save Q1=B (correct), and submit Q2=D (wrong) in form POST
        self.client.post(
            reverse('autosave_quiz_answer', args=[self.quiz.quiz_id]),
            data=json.dumps({
                'attempt_id': attempt.attempt_id,
                'question_id': self.q1.question_id,
                'selected_answer': 'B',
            }),
            content_type='application/json'
        )

        submit_url = reverse('submit_quiz', args=[self.quiz.quiz_id])
        post_data = {
            'attempt_id': attempt.attempt_id,
            'submission_token': attempt.submission_token,
            f'question_{self.q1.question_id}': 'B',
            f'question_{self.q2.question_id}': 'D',
        }
        submit_resp = self.client.post(submit_url, data=post_data)
        self.assertEqual(submit_resp.status_code, 302)

        attempt.refresh_from_db()
        self.assertTrue(attempt.is_locked)
        self.assertEqual(attempt.status, 'Completed')
        self.assertIsNotNone(attempt.submission_time)

        result = QuizResult.objects.get(attempt=attempt)
        self.assertEqual(result.score, 1)
        self.assertEqual(result.total_marks, 2)
        self.assertEqual(result.result_status, 'Pass')
        self.assertTrue(Revision.objects.filter(student=self.student_a, question=self.q2).exists())

        # Cannot modify answer after submission
        tamper_resp = self.client.post(
            reverse('autosave_quiz_answer', args=[self.quiz.quiz_id]),
            data=json.dumps({
                'attempt_id': attempt.attempt_id,
                'question_id': self.q2.question_id,
                'selected_answer': 'A',
            }),
            content_type='application/json'
        )
        self.assertEqual(tamper_resp.status_code, 403)
        self.assertEqual(QuizAnswer.objects.get(attempt=attempt, question=self.q2).selected_answer, 'D')

        # Duplicate submission must NOT create a second QuizResult
        dup_resp = self.client.post(submit_url, data=post_data)
        self.assertEqual(dup_resp.status_code, 302)
        self.assertEqual(QuizResult.objects.filter(student=self.student_a, quiz=self.quiz).count(), 1)

    def test_cross_student_isolation(self):
        self.client.force_login(self.student_a)
        self.client.get(reverse('take_quiz', args=[self.quiz.quiz_id]))
        attempt_a = QuizAttempt.objects.get(student=self.student_a, quiz=self.quiz)

        # Student B attempts to tamper with Student A's attempt
        self.client.force_login(self.student_b)
        autosave_resp = self.client.post(
            reverse('autosave_quiz_answer', args=[self.quiz.quiz_id]),
            data=json.dumps({
                'attempt_id': attempt_a.attempt_id,
                'question_id': self.q1.question_id,
                'selected_answer': 'B',
            }),
            content_type='application/json'
        )
        self.assertEqual(autosave_resp.status_code, 403)

        violation_resp = self.client.post(
            reverse('log_quiz_violation', args=[self.quiz.quiz_id]),
            data=json.dumps({
                'attempt_id': attempt_a.attempt_id,
                'violation_type': 'tab_switch',
            }),
            content_type='application/json'
        )
        self.assertEqual(violation_resp.status_code, 403)

        submit_resp = self.client.post(
            reverse('submit_quiz', args=[self.quiz.quiz_id]),
            data={
                'attempt_id': attempt_a.attempt_id,
                'submission_token': attempt_a.submission_token,
            }
        )
        self.assertEqual(submit_resp.status_code, 302)
        attempt_a.refresh_from_db()
        self.assertFalse(attempt_a.is_locked)

        # Student A submits legitimately; Student B cannot view Student A's result
        self.client.force_login(self.student_a)
        self.client.post(
            reverse('submit_quiz', args=[self.quiz.quiz_id]),
            data={'attempt_id': attempt_a.attempt_id, 'submission_token': attempt_a.submission_token}
        )
        result_a = QuizResult.objects.get(attempt=attempt_a)

        self.client.force_login(self.student_b)
        result_view_resp = self.client.get(reverse('quiz_result', args=[result_a.result_id]))
        self.assertEqual(result_view_resp.status_code, 403)

    def test_tab_switch_and_fullscreen_violation_logging_and_policy(self):
        self.client.force_login(self.student_a)
        self.client.get(reverse('take_quiz', args=[self.quiz.quiz_id]))
        attempt = QuizAttempt.objects.get(student=self.student_a, quiz=self.quiz)

        violation_url = reverse('log_quiz_violation', args=[self.quiz.quiz_id])

        # Default policy: max_tab_switches=3, auto_submit_on_max_violations=False
        for i in range(1, 5):
            r = self.client.post(
                violation_url,
                data=json.dumps({
                    'attempt_id': attempt.attempt_id,
                    'violation_type': 'tab_switch',
                    'details': f'Switch #{i}'
                }),
                content_type='application/json'
            )
            self.assertEqual(r.status_code, 200)
            data = r.json()
            self.assertEqual(data['tab_switch_count'], i)
            self.assertFalse(data['auto_submit'])
            self.assertIn('Warning! Do not switch tabs', data['warning_message'])

        # Full-screen exit logging
        fs_resp = self.client.post(
            violation_url,
            data=json.dumps({
                'attempt_id': attempt.attempt_id,
                'violation_type': 'fullscreen_exit',
                'details': 'Pressed Escape'
            }),
            content_type='application/json'
        )
        self.assertEqual(fs_resp.status_code, 200)
        self.assertEqual(fs_resp.json()['fullscreen_exit_count'], 1)
        self.assertEqual(QuizViolationLog.objects.filter(attempt=attempt).count(), 5)

        # Enable auto-submit policy and verify next violation signals auto_submit=True
        self.settings_obj.max_tab_switches = 4
        self.settings_obj.auto_submit_on_max_violations = True
        self.settings_obj.save()

        r5 = self.client.post(
            violation_url,
            data=json.dumps({
                'attempt_id': attempt.attempt_id,
                'violation_type': 'tab_switch',
                'details': 'Switch #5'
            }),
            content_type='application/json'
        )
        self.assertEqual(r5.status_code, 200)
        self.assertTrue(r5.json()['auto_submit'])

    def test_admin_quiz_security_panel_access_and_settings_update(self):
        # Student cannot access admin quiz security page
        self.client.force_login(self.student_a)
        student_resp = self.client.get(reverse('admin_quiz_security'))
        self.assertEqual(student_resp.status_code, 302)

        # Admin can view and update settings
        self.client.force_login(self.admin_user)
        admin_resp = self.client.get(reverse('admin_quiz_security'))
        self.assertEqual(admin_resp.status_code, 200)
        self.assertContains(admin_resp, 'Quiz Security Settings')

        post_resp = self.client.post(reverse('admin_quiz_security'), data={
            'security_enabled': 'on',
            'tab_switch_detection': 'on',
            'fullscreen_required': '',  # disabled
            'block_shortcuts': 'on',
            'max_tab_switches': 5,
            'auto_submit_on_max_violations': 'on',
        })
        self.assertEqual(post_resp.status_code, 302)

        updated = QuizSecuritySettings.get_settings()
        self.assertTrue(updated.security_enabled)
        self.assertTrue(updated.tab_switch_detection)
        self.assertFalse(updated.fullscreen_required)
        self.assertTrue(updated.block_shortcuts)
        self.assertEqual(updated.max_tab_switches, 5)
        self.assertTrue(updated.auto_submit_on_max_violations)

    def test_csrf_protection_enforced_on_quiz_endpoints(self):
        csrf_client = Client(enforce_csrf_checks=True)
        csrf_client.force_login(self.student_a)
        csrf_client.get(reverse('take_quiz', args=[self.quiz.quiz_id]))
        attempt = QuizAttempt.objects.get(student=self.student_a, quiz=self.quiz)

        resp = csrf_client.post(
            reverse('autosave_quiz_answer', args=[self.quiz.quiz_id]),
            data=json.dumps({
                'attempt_id': attempt.attempt_id,
                'question_id': self.q1.question_id,
                'selected_answer': 'B',
            }),
            content_type='application/json'
        )
        # settings.CSRF_FAILURE_VIEW redirects on failure (302) or 403
        self.assertIn(resp.status_code, (302, 403))
