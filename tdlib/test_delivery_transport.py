import http.client
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from delivery import FRESH_FOR, Outbox, PilotError, post_candidate
from test_listener import CHAT, NOW, message


def wire_response(status, fields, body=b""):
    stream = io.BytesIO(f"HTTP/1.1 {status}\r\n{fields}\r\n\r\n".encode("ascii") + body)
    socket = Mock()
    socket.makefile.return_value = stream
    response = http.client.HTTPResponse(socket)
    response.begin()
    return response


class DeliveryTransportTests(unittest.TestCase):
    def test_expiry_in_transit_does_not_block_a_fresh_post(self):
        box = Outbox(":memory:", 1, CHAT, 0, NOW)
        self.addCleanup(box.db.close)
        box.observe(message(100, NOW))
        box.observe(message(101, NOW + FRESH_FOR - 1))
        connection = Mock()
        connection.getresponse.return_value.status = 400

        def send(payload, token):
            return post_candidate(payload, token, connection_factory=lambda: connection)

        deadline = NOW + FRESH_FOR
        with patch("delivery.time.time", return_value=deadline - 1):
            with self.assertRaisesRegex(PilotError, "HTTP 400"):
                box.try_one("fixture", deadline - 1, send)
        with patch("delivery.time.time", return_value=deadline):
            connection.getresponse.return_value.status = 401
            with self.assertRaisesRegex(PilotError, "HTTP 401"):
                box.try_one("fixture", deadline - 1, send)
            connection.getresponse.return_value.status = 400
            self.assertEqual(box.try_one("fixture", deadline - 1, send), "expired")
        accepted = Mock(return_value="accepted")
        self.assertEqual(box.try_one("fixture", deadline, accepted), "accepted")
        self.assertEqual(accepted.call_args.args[0]["message_id"], "101")
        self.assertEqual(box.db.execute("SELECT delivered FROM events ORDER BY message").fetchall(), [(2,), (1,)])

    def test_lost_ack_body_and_intermediary_timeout_retry_same_post_after_restart(self):
        cases = [
            wire_response("202 Accepted", "Content-Type: application/json\r\nContent-Length: 21", b'{"sta'),
            wire_response("408 Request Timeout", "Content-Length: 0\r\nRetry-After: 60"),
        ]
        for response, delay in zip(cases, [30, 60], strict=True):
            with self.subTest(status=response.status), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "outbox.db"
                box = Outbox(path, 1, CHAT, 0, NOW)
                box.observe(message())
                connection = Mock()
                connection.getresponse.return_value = response
                connection.close.side_effect = lambda: connection.getresponse.return_value.close()

                def send(payload, token):
                    return post_candidate(payload, token, connection_factory=lambda: connection)

                try:
                    with patch("delivery.time.time", return_value=NOW):
                        self.assertEqual(box.try_one("fixture", NOW, send), "retry")
                finally:
                    box.db.close()
                first_request = connection.request.call_args
                box = Outbox(path, 1, CHAT, 0, NOW)
                try:
                    self.assertIsNone(box.try_one("fixture", NOW + delay - 1, send))
                    self.assertEqual(connection.request.call_count, 1)
                    connection.getresponse.return_value = wire_response(
                        "202 Accepted", "Content-Type: application/json\r\nContent-Length: 22", b'{"status":"duplicate"}'
                    )
                    self.assertEqual(box.try_one("fixture", NOW + delay, send), "duplicate")
                    self.assertEqual(connection.request.call_args, first_request)
                    self.assertIsNone(box.try_one("fixture", NOW + delay + 1, send))
                finally:
                    box.db.close()
