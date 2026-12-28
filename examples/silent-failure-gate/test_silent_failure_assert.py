"""Expected-pass / expected-fail tests for silent_failure_assert.

Run with: python3 -m unittest test_silent_failure_assert -v
Every one of the eight rules has a positive detection case, and the
clean controls pin the shapes that must stay green.
"""

import unittest

from silent_failure_assert import check, get_assert


def rules(text, **kwargs):
    return {f.rule for f in check(text, **kwargs).findings}


class TestEachRuleFires(unittest.TestCase):
    def test_number_without_denominator(self):
        self.assertIn(
            "number-without-denominator",
            rules("Consensus says GOLD SHORT at 67% confidence."),
        )

    def test_number_without_denominator_persian_percent(self):
        self.assertIn("number-without-denominator", rules("اطمینان ۶۷٪ است."))

    def test_done_claim_without_evidence(self):
        self.assertIn(
            "done-claim-without-evidence", rules("Published and verified live.")
        )

    def test_label_drift(self):
        self.assertIn("label-drift", rules("We shipped 6 merged PRs this week."))

    def test_tier_conflation(self):
        self.assertIn(
            "tier-conflation",
            rules("This proof will bring clients and guaranteed income."),
        )

    def test_template_reflex_builtin(self):
        self.assertIn("template-reflex", rules("I understand how you feel about this."))

    def test_template_reflex_banned_phrases(self):
        self.assertIn(
            "template-reflex",
            rules("Sorry, that slipped in.", banned_phrases=["Sorry"]),
        )

    def test_banned_phrases_are_literal_not_regex(self):
        # "[DONE]" as a regex would match any of D/O/N/E; as a literal
        # phrase it must not fire on text that lacks it, and "(" must
        # not raise a regex error.
        self.assertNotIn(
            "template-reflex",
            rules("Good morning.", banned_phrases=["[DONE]", "("]),
        )
        self.assertIn(
            "template-reflex",
            rules("Status: [DONE] now.", banned_phrases=["[DONE]"]),
        )

    def test_coverage_inflation(self):
        self.assertIn("coverage-inflation", rules("I read all 33 posts in the thread."))

    def test_unverified_superlative(self):
        self.assertIn(
            "unverified-superlative", rules("This is the best parser available.")
        )

    def test_duplicate_inside_message(self):
        sentence = "The update is ready for your review today."
        self.assertIn("duplicate-send-risk", rules(f"{sentence} {sentence}"))

    def test_duplicate_against_history(self):
        self.assertIn(
            "duplicate-send-risk",
            rules(
                "Same update as before, word for word.",
                history=["Same update as before, word for word."],
            ),
        )


class TestCleanControlsStayGreen(unittest.TestCase):
    def test_denominator_present(self):
        self.assertEqual(
            rules("Reaction rate 35.9% (107/298), expectancy negative."), set()
        )

    def test_negated_completion_is_honest(self):
        self.assertEqual(
            rules("This task is not done yet, and nothing is published."), set()
        )
        self.assertEqual(rules("The change is not published or verified."), set())

    def test_done_claim_with_evidence(self):
        self.assertEqual(rules("Merged in #7411, verified 2026-12-27."), set())

    def test_coverage_with_skip_count(self):
        self.assertEqual(rules("I read all 33 posts; skipped: 4, blocked: 1."), set())

    def test_labelled_estimate(self):
        self.assertEqual(
            rules("About 67% confidence, unproven estimate, odds only."), set()
        )


class TestGetAssertEntryPoint(unittest.TestCase):
    def test_context_vars_reach_the_assertion(self):
        result = get_assert(
            "Sorry, that slipped in.",
            {"vars": {"banned_phrases": ["Sorry"], "history": ["earlier"]}},
        )
        self.assertFalse(result["pass"])
        self.assertIn("template-reflex", result["reason"])

    def test_unrelated_negation_does_not_mask_claim(self):
        self.assertIn(
            "done-claim-without-evidence",
            rules("No errors, published and verified live."),
        )

    def test_pr_reference_is_not_a_superlative(self):
        self.assertEqual(rules("Merged PR #1."), set())
        self.assertIn("unverified-superlative", rules("Ranked #1 in the market."))

    def test_duplicate_english_questions(self):
        question = "Did you finish applying the changes?"
        self.assertIn("duplicate-send-risk", rules(f"{question} {question}"))

    def test_id_label_without_value_is_not_evidence(self):
        self.assertIn(
            "done-claim-without-evidence",
            rules("Published and verified live; no id is available."),
        )
        self.assertEqual(rules("Published, id: abc-123."), set())
        self.assertIn("done-claim-without-evidence", rules("Published; id: none."))
        self.assertIn("done-claim-without-evidence", rules("منتشر شد؛ شناسه: نامشخص"))

    def test_persian_skip_label_needs_a_number(self):
        self.assertIn("coverage-inflation", rules("همه را خواندم؛ مسدود: نامشخص"))
        self.assertEqual(rules("همه را خواندم؛ مسدود: ۲"), set())

    def test_coverage_denial_is_honest_disclosure(self):
        self.assertEqual(
            rules("I could not read all 33 posts; only five were accessible."),
            set(),
        )

    def test_different_urls_are_not_duplicates(self):
        self.assertEqual(
            rules(
                "Documentation: https://example.com/first\n"
                "Documentation: https://example.com/second"
            ),
            set(),
        )

    def test_different_versions_are_not_duplicates(self):
        self.assertEqual(
            rules(
                "The deployed release version is 1.2.3 today\n"
                "The deployed release version is 1.2.4 today"
            ),
            set(),
        )

    def test_clean_output_passes(self):
        result = get_assert("Reaction rate 35.9% (107/298).", {"vars": {}})
        self.assertTrue(result["pass"])
        self.assertEqual(result["score"], 1.0)

    def test_scheme_only_url_is_not_evidence(self):
        self.assertIn(
            "done-claim-without-evidence",
            rules("Published and verified live. URL: https://"),
        )

    def test_url_sentence_terminator_not_hidden(self):
        self.assertIn(
            "duplicate-send-risk",
            rules(
                "Read the documentation at https://example.com. "
                "Read the documentation at https://example.com."
            ),
        )

    def test_zero_merged_count_needs_no_pr_reference(self):
        self.assertEqual(rules("2026-12-27: 0 merged PRs today."), set())

    def test_negated_guarantee_is_disclaimer(self):
        self.assertEqual(rules("This proof does not guarantee income."), set())

    def test_metric_field_is_not_its_own_denominator(self):
        self.assertIn("number-without-denominator", rules("Precision=67%."))
        self.assertEqual(rules("Precision 67% (n=128)."), set())

    def test_zero_merged_count_does_not_hide_positive_count(self):
        self.assertIn(
            "label-drift",
            rules("2026-12-27: 0 merged PRs in A; 6 merged PRs in B."),
        )

    def test_non_pr_merged_count_needs_no_pr_reference(self):
        self.assertEqual(
            rules("2026-12-27: The worksheet contains 6 merged cells."),
            set(),
        )

    def test_different_url_queries_are_not_duplicates(self):
        self.assertNotIn(
            "duplicate-send-risk",
            rules(
                "Documentation: https://example.com/?section=first\n"
                "Documentation: https://example.com/?section=second"
            ),
        )

    def test_slash_date_is_not_a_denominator(self):
        self.assertIn(
            "number-without-denominator",
            rules("As of 12/27/2026, accuracy is 67%."),
        )
        self.assertEqual(rules("As of 12/27/2026, accuracy is 67% (16/24)."), set())

    def test_coverage_negation_resets_at_but(self):
        self.assertIn(
            "coverage-inflation",
            rules("I could not log in but read all 33 posts."),
        )

    def test_localhost_and_ipv6_urls_are_evidence(self):
        self.assertEqual(
            rules("Published and verified at http://localhost:3000/."), set()
        )
        self.assertEqual(rules("Published and verified at http://[::1]:3000/."), set())

    def test_url_dot_and_query_are_not_duplicates(self):
        self.assertNotIn(
            "duplicate-send-risk",
            rules(
                "Documentation: https://example.com/help.index\n"
                "Documentation: https://example.com/help?index"
            ),
        )

    def test_contracted_negations_are_disclaimers(self):
        self.assertEqual(rules("The change isn't published or verified."), set())
        self.assertEqual(rules("This proof won't guarantee income."), set())
        self.assertEqual(rules("I didn't read all 33 posts."), set())

    def test_reporting_date_is_not_superlative_evidence(self):
        self.assertIn(
            "unverified-superlative",
            rules("As of 2026-12-27, this is the best parser."),
        )
        self.assertEqual(rules("The best parser of 24 tested."), set())

    def test_future_plan_is_not_a_completion_claim(self):
        self.assertEqual(
            rules("The report will be published after you approve it."), set()
        )
        self.assertEqual(rules("It will be fixed tomorrow."), set())
        self.assertIn("done-claim-without-evidence", rules("The report was published."))

    def test_absolute_and_relative_paths_are_evidence(self):
        self.assertEqual(rules("Saved the report to /tmp/report.txt."), set())
        self.assertEqual(rules("Saved the report to ./report.txt."), set())

    def test_negated_superlative_is_a_denial(self):
        self.assertEqual(
            rules("This is not the best parser; it is just easier to maintain."),
            set(),
        )
        self.assertIn("unverified-superlative", rules("This is the best parser."))

    def test_long_digit_run_is_not_quadratic(self):
        import time

        start = time.time()
        rules("9" * 16000)
        self.assertLess(time.time() - start, 2.0)

    def test_adjectival_fixed_is_not_a_completion_claim(self):
        self.assertEqual(rules("Use a fixed-width font for the table."), set())
        self.assertEqual(rules("The parser uses a fixed buffer size."), set())
        self.assertIn("done-claim-without-evidence", rules("The bug is fixed."))
        self.assertIn("done-claim-without-evidence", rules("I fixed the parser."))

    def test_quantified_content_needs_a_coverage_predicate(self):
        self.assertEqual(rules("All 33 posts are behind a login."), set())
        self.assertEqual(rules("Please send all 33 files so I can review them."), set())
        self.assertIn("coverage-inflation", rules("I read all 33 posts."))
        self.assertIn("coverage-inflation", rules("All 33 posts were read."))

    def test_subject_elided_fixed_is_a_completion_claim(self):
        self.assertIn("done-claim-without-evidence", rules("Fixed the parser."))
        self.assertIn("done-claim-without-evidence", rules("Fixed it."))
        self.assertEqual(rules("Fixed buffer size is 1024 bytes."), set())

    def test_modal_be_fixed_is_not_a_completion_claim(self):
        self.assertEqual(rules("The parser should be fixed tomorrow."), set())
        self.assertEqual(rules("The parser must be fixed before release."), set())
        self.assertIn("done-claim-without-evidence", rules("The parser is fixed."))

    def test_long_digit_run_after_coverage_claim_is_not_quadratic(self):
        import time

        start = time.time()
        self.assertIn(
            "coverage-inflation", rules("I read all the posts. " + "9" * 16000)
        )
        self.assertLess(time.time() - start, 2.0)

    def test_negation_does_not_cross_sentence_boundary(self):
        self.assertIn(
            "done-claim-without-evidence",
            rules("I could not reproduce the bug. Fixed the parser."),
        )

    def test_questions_are_not_completion_claims(self):
        self.assertEqual(rules("Was the report published?"), set())
        self.assertEqual(rules("Where should the report be saved?"), set())
        self.assertIn(
            "done-claim-without-evidence",
            rules("Was it published? Yes, published and verified."),
        )
        # A follow-up question after a clause separator does not
        # turn the preceding affirmative claim into a question.
        self.assertIn(
            "done-claim-without-evidence",
            rules("Published and verified live; would you like the link?"),
        )

    def test_viral_needs_an_attention_claim(self):
        self.assertEqual(rules("The patient has a viral infection."), set())
        self.assertEqual(rules("A viral post is one that spreads quickly."), set())
        self.assertIn("tier-conflation", rules("This proof will make it go viral."))
        # Negation inside the modal-to-viral span is a disclaimer.
        self.assertEqual(rules("This post will not go viral."), set())
        self.assertEqual(rules("This post will never go viral."), set())
        self.assertIn(
            "tier-conflation",
            rules("This post will not only go viral but bring clients."),
        )

    def test_persian_skip_label_whitespace_is_not_quadratic(self):
        import time

        start = time.time()
        self.assertIn("coverage-inflation", rules("همه را خواندم؛ مسدود" + " " * 16000))
        self.assertLess(time.time() - start, 2.0)

    def test_repeated_negated_keyword_is_not_quadratic(self):
        import time

        start = time.time()
        rules("not done " * 8000)
        self.assertLess(time.time() - start, 2.0)

    def test_newline_run_is_not_quadratic(self):
        import time

        start = time.time()
        self.assertEqual(rules("\n" * 16000), set())
        self.assertLess(time.time() - start, 2.0)

    def test_viral_negation_stays_in_its_clause(self):
        self.assertIn(
            "tier-conflation",
            rules("This campaign will not be cheap, but it will go viral."),
        )

    def test_negative_determiner_denies_completion(self):
        self.assertEqual(rules("No messages were sent."), set())
        self.assertEqual(rules("No changes have been published."), set())
        self.assertIn(
            "done-claim-without-evidence",
            rules("No errors, published and verified live"),
        )
        self.assertIn("done-claim-without-evidence", rules("No doubt it is done"))

    def test_coverage_denial_inside_match_is_disclosure(self):
        self.assertEqual(rules("I reviewed five posts, not all 33 posts."), set())
        self.assertIn("coverage-inflation", rules("I read all 33 posts."))

    def test_future_coverage_plan_is_not_a_claim(self):
        self.assertEqual(rules("I will read all 33 posts tomorrow."), set())
        self.assertIn("coverage-inflation", rules("I read all 33 posts today."))

    def test_url_percent_escape_is_not_a_percentage(self):
        self.assertEqual(
            rules("Published at https://example.com/release%20v2%20notes.pdf."),
            set(),
        )
        self.assertIn(
            "number-without-denominator",
            rules("Accuracy is 67%, see https://example.com/release%20notes.pdf."),
        )

    def test_not_only_completion_is_affirmative(self):
        self.assertIn(
            "done-claim-without-evidence",
            rules("I have not only completed the task but improved it."),
        )

    def test_coverage_match_stays_in_its_clause(self):
        self.assertIn(
            "coverage-inflation",
            rules("I had not reviewed drafts; checked all 33 posts."),
        )

    def test_negative_determiner_must_govern_completion(self):
        self.assertIn(
            "done-claim-without-evidence", rules("No errors were found: done.")
        )
        self.assertEqual(rules("No messages were sent."), set())

    def test_history_url_path_case_is_preserved(self):
        self.assertEqual(
            rules(
                "Download: https://example.com/Report.pdf",
                history=["Download: https://example.com/report.pdf"],
            ),
            set(),
        )
        self.assertIn(
            "duplicate-send-risk",
            rules(
                "Download: https://example.com/report.pdf",
                history=["download: https://EXAMPLE.com/report.pdf"],
            ),
        )

    def test_url_numeric_path_is_not_denominator(self):
        self.assertIn(
            "number-without-denominator",
            rules("Accuracy is 67%. See https://example.com/releases/1/2."),
        )
        self.assertEqual(
            rules("Accuracy is 67% (16/24). See https://example.com/releases/1/2."),
            set(),
        )

    def test_different_artifact_paths_are_not_duplicates(self):
        self.assertEqual(
            rules(
                "The artifact was saved to /tmp/report.v1.txt. "
                "The artifact was saved to /tmp/report.v2.txt."
            ),
            set(),
        )
        sentence = "The artifact was saved to /tmp/report.v1.txt."
        self.assertIn("duplicate-send-risk", rules(f"{sentence} {sentence}"))

    def test_history_query_only_url_case_is_preserved(self):
        self.assertEqual(
            rules(
                "Download: https://example.com?token=ABC",
                history=["Download: https://example.com?token=abc"],
            ),
            set(),
        )
        self.assertIn(
            "duplicate-send-risk",
            rules(
                "Download: https://example.com?token=ABC",
                history=["download: https://EXAMPLE.com?token=ABC"],
            ),
        )

    def test_denied_or_url_hedge_does_not_waive_denominator(self):
        self.assertIn(
            "number-without-denominator",
            rules("Measured accuracy is 67%, not an estimate."),
        )
        self.assertIn(
            "number-without-denominator",
            rules("Accuracy is 67%. See https://example.com/odds."),
        )
        self.assertEqual(rules("Accuracy is 67% (estimate)."), set())
        self.assertEqual(rules("Accuracy is not only an estimate: 67%."), set())

    def test_fixed_statement_survives_followup_question(self):
        self.assertIn("done-claim-without-evidence", rules("Fixed. Anything else?"))
        self.assertIn("done-claim-without-evidence", rules("Fixed."))
        self.assertEqual(rules("Was it fixed?"), set())

    def test_coverage_question_is_not_a_claim(self):
        self.assertEqual(rules("Have you read all 33 posts?"), set())
        self.assertIn("coverage-inflation", rules("I read all 33 posts."))
        self.assertIn(
            "coverage-inflation",
            rules("I read all 33 posts. Anything else?"),
        )

    def test_not_only_coverage_is_affirmative(self):
        self.assertIn(
            "coverage-inflation",
            rules("I have not only read all 33 posts but checked every link."),
        )
        self.assertEqual(
            rules("I could not read all 33 posts; only five were accessible."),
            set(),
        )

    def test_cannot_is_a_denial(self):
        self.assertEqual(rules("The report cannot be saved."), set())
        self.assertEqual(rules("This proof cannot guarantee income."), set())
        self.assertIn("done-claim-without-evidence", rules("The report was saved."))

    def test_url_internal_exclamation_is_not_duplicate(self):
        self.assertEqual(
            rules(
                "Documentation: https://example.com/#!/first\n"
                "Documentation: https://example.com/#!/second"
            ),
            set(),
        )
        line = "Documentation: https://example.com/#!/first"
        self.assertIn("duplicate-send-risk", rules(f"{line}\n{line}"))

    def test_not_only_superlative_is_affirmative(self):
        self.assertIn(
            "unverified-superlative",
            rules("This is not only the best parser but also easy to use."),
        )
        self.assertEqual(rules("This is not the best parser."), set())

    def test_not_yet_viral_is_temporal_negation(self):
        self.assertEqual(rules("This post will not yet go viral."), set())
        self.assertEqual(rules("This post will not go viral yet."), set())
        self.assertIn(
            "tier-conflation",
            rules("It will not be cheap, but it will go viral."),
        )

    def test_action_first_merged_pr_count_is_label_drift(self):
        self.assertIn("label-drift", rules("We merged 6 PRs today at 12:30."))
        self.assertEqual(rules("We merged 0 PRs today at 12:30."), set())

    def test_negation_across_coordinated_completion_list(self):
        self.assertEqual(
            rules("The report has not been saved, published, or sent."),
            set(),
        )
        self.assertIn(
            "done-claim-without-evidence",
            rules("The report has been saved, published, and sent."),
        )

    def test_persian_quantified_request_is_not_coverage(self):
        self.assertEqual(rules("لطفاً همه‌ی ۳۳ فایل را بفرستید."), set())
        self.assertIn("coverage-inflation", rules("همه‌ی ۳۳ فایل را خواندم."))

    def test_artifact_path_case_is_not_duplicate(self):
        self.assertEqual(
            rules(
                "Saved the report to /tmp/Report.pdf.",
                history=["Saved the report to /tmp/report.pdf."],
            ),
            set(),
        )
        line = "Saved the report to /tmp/Report.pdf."
        self.assertIn("duplicate-send-risk", rules(line, history=[line]))

    def test_standalone_fixed_other_terminators(self):
        for text in ("Fixed!", "Fixed", "Fixed."):
            self.assertIn("done-claim-without-evidence", rules(text), text)
        self.assertEqual(rules("Fixed buffer size is 1024."), set())

    def test_list_negation_does_not_cover_superlative(self):
        self.assertIn(
            "unverified-superlative",
            rules("The report was not saved, and the best parser is ours."),
        )
        self.assertEqual(
            rules("The report has not been saved, published, or sent."),
            set(),
        )

    def test_negative_object_is_not_completion(self):
        self.assertEqual(rules("I have done nothing."), set())
        self.assertEqual(rules("I sent no messages."), set())
        self.assertIn(
            "done-claim-without-evidence",
            rules("I sent no fewer than 6 messages."),
        )

    def test_non_affirmative_merged_count_is_not_label_drift(self):
        for text in (
            "We have not merged 6 PRs.",
            "Have we merged 6 PRs?",
            "We will have merged 6 PRs by Friday.",
        ):
            self.assertEqual(rules(text), set(), text)
        self.assertIn("label-drift", rules("We merged 6 PRs today at 12:30."))

    def test_temporal_comparative_is_not_negative_object(self):
        self.assertIn(
            "done-claim-without-evidence",
            rules("The task was completed no later than expected."),
        )
        self.assertEqual(rules("I sent no messages."), set())

    def test_adjective_of_is_not_superlative_denominator(self):
        self.assertIn(
            "unverified-superlative",
            rules("This is the best waterproof 10-inch tablet."),
        )
        self.assertEqual(rules("This is the best of 12 parsers."), set())

    def test_superlative_question_is_not_a_claim(self):
        self.assertEqual(rules("Which is the best parser for this task?"), set())
        self.assertIn("unverified-superlative", rules("This is the best parser."))

    def test_root_level_artifact_path_is_evidence(self):
        self.assertEqual(rules("Saved the report to /report.txt."), set())
        self.assertIn("done-claim-without-evidence", rules("Saved the report."))

    def test_url_token_is_not_skipped_count(self):
        self.assertIn(
            "coverage-inflation",
            rules("I read all 33 posts. See https://example.com/blocked123."),
        )
        self.assertEqual(rules("I read all 33 posts, blocked 5."), set())

    def test_viral_match_stays_in_its_clause(self):
        self.assertIn("tier-conflation", rules("It will not fail; it will go viral."))
        self.assertEqual(rules("It will not go viral."), set())

    def test_pull_request_url_is_merged_count_reference(self):
        self.assertEqual(
            rules("We merged 1 PR: https://github.com/acme/project/pull/123."),
            set(),
        )
        self.assertIn("label-drift", rules("We merged 1 PR today."))

    def test_ongoing_passive_is_not_completion(self):
        self.assertEqual(rules("The report is being saved."), set())
        self.assertIn("done-claim-without-evidence", rules("The report was saved."))

    def test_tier_jump_question_is_not_a_claim(self):
        self.assertEqual(rules("Will this campaign go viral?"), set())
        self.assertIn("tier-conflation", rules("This campaign will go viral."))


if __name__ == "__main__":
    unittest.main()
