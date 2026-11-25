from copy import deepcopy
import unittest
from unittest.mock import patch

import migration_web as web


def snapshot(receipt_hash):
    return {
        'tables': {**{table: {'count': 1, 'sha256': table} for table in web.PRIMARY},
                   web.RECEIPTS: {'count': 2, 'sha256': receipt_hash}},
        'unfinished': 0,
        'artifact': {'id': 'control', 'sha256': 'same-control'},
    }


class ReceiptProjectionTest(unittest.TestCase):
    def test_old_archive_accepts_only_the_exact_legacy_receipt_projection(self):
        actual, expected, connection = snapshot('full-row-hash'), snapshot('legacy-row-hash'), object()
        with patch.object(web, 'send') as send, patch.object(web, 'tagged', return_value={
            'allTelemetryNull': True, 'fingerprint': expected['tables'][web.RECEIPTS],
        }) as tagged:
            self.assertEqual(web.matching_snapshot(connection, actual, expected, None), expected)
        tagged.assert_called_once_with(connection, 'PERO_LEGACY_RECEIPTS')
        query = send.call_args.args[1]
        for column in web.RECEIPT_TELEMETRY:
            self.assertIn(f"t.{column} IS NOT NULL", query)
            self.assertIn(f"'{column}'", query)
        self.assertEqual(actual, snapshot('full-row-hash'))

    def test_legacy_mode_rejects_non_null_telemetry_or_a_changed_legacy_row(self):
        actual, expected = snapshot('full-row-hash'), snapshot('legacy-row-hash')
        legacy = expected['tables'][web.RECEIPTS]
        for found in ({'allTelemetryNull': False, 'fingerprint': legacy},
                      {'allTelemetryNull': True, 'fingerprint': {**legacy, 'sha256': 'changed'}}):
            with self.subTest(found=found), patch.object(web, 'send'), patch.object(web, 'tagged', return_value=found):
                self.assertIsNone(web.matching_snapshot(object(), actual, expected, None))
                self.assertIsNone(web.matching_snapshot(object(), actual, expected, web.RECEIPT_BEFORE_TELEMETRY))

    def test_current_archive_uses_full_fingerprint_without_fallback(self):
        current, connection = snapshot('full-row-hash'), object()
        with patch.object(web, 'send') as send:
            self.assertEqual(web.matching_snapshot(connection, current, deepcopy(current), web.RECEIPT_WITH_TELEMETRY), current)
            self.assertIsNone(web.matching_snapshot(connection, current, snapshot('other-row-hash'), web.RECEIPT_WITH_TELEMETRY))
            send.assert_not_called()

    def test_other_table_control_artifact_and_row_count_mismatches_never_use_fallback(self):
        current, expected = snapshot('full-row-hash'), snapshot('legacy-row-hash')
        variants = [deepcopy(current) for _ in range(4)]
        variants[0]['tables']['web_revisions']['sha256'] = 'changed'
        variants[1]['tables'][web.RECEIPTS]['count'] += 1
        variants[2]['artifact']['sha256'] = 'changed'
        variants[3]['unfinished'] = 1
        with patch.object(web, 'send') as send:
            for actual in variants:
                self.assertIsNone(web.matching_snapshot(object(), actual, expected, None))
            send.assert_not_called()

    def test_a_pre_009_declaration_cannot_bypass_verification_of_a_full_009_row(self):
        current, connection = snapshot('full-row-hash'), object()
        with patch.object(web, 'receipt_projection', return_value=web.RECEIPT_WITH_TELEMETRY), patch.object(web, 'send'), \
             patch.object(web, 'tagged', return_value={'allTelemetryNull': False, 'fingerprint': current['tables'][web.RECEIPTS]}):
            self.assertIsNone(web.matching_snapshot(connection, current, deepcopy(current), web.RECEIPT_BEFORE_TELEMETRY))


if __name__ == '__main__':
    unittest.main()
