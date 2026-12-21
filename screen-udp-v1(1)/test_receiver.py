import unittest
from udp_receiver import Receiver


def chunk(seq, part, version=1, session="a"):
    return dict(vehicle="OMO_0008", v=1, type="global", frame="map", session=session,
                seq=seq, origin_id=1, map_version="m", path_id="global",
                version=version, part=part, parts=2, valid=True,
                points_mm=[[part, 2, 3]] * (16 if part == 0 else 1))


class TestReceiver(unittest.TestCase):
    def test_loss_reorder_and_repair(self):
        r = Receiver()
        self.assertFalse(r.accept(chunk(1, 1), 0))
        self.assertFalse(r.accept(chunk(1, 1), .1))
        self.assertFalse(r.accept(chunk(3, 1), .2))
        self.assertEqual(r.missing, 1)
        self.assertTrue(r.accept(chunk(2, 0), .3))
        self.assertEqual(r.data["global"], [[0, 2, 3]] * 16 + [[1, 2, 3]])
        self.assertEqual((r.missing, r.stats["duplicate"], r.stats["reordered"]), (0, 1, 1))
        r.accept(chunk(4, 0, 2), .4)
        self.assertNotIn("global", r.data)
        self.assertFalse(r.accept(chunk(5, 1), .5))
        r.expire(4)
        self.assertFalse(r.pending)
        self.assertEqual(r.stats["expired"], 1)
        r.accept(chunk(6, 1, 2), 4.1)
        self.assertTrue(r.accept(chunk(7, 0, 2), 4.2))
        r.accept(dict(chunk(9, 0, 3), valid=False, parts=0), 4.3)
        self.assertFalse(r.accept(chunk(8, 1, 2), 4.4))
        self.assertNotIn("global", r.data)

    def test_restart_and_origin(self):
        r = Receiver()
        for session in ["a", "b"]:
            r.accept(chunk(1, 0, session=session), 1)
            self.assertNotIn("global", r.data)
            self.assertTrue(r.accept(chunk(2, 1, session=session), 2))
        self.assertFalse(r.accept(chunk(3, 0), 3))
        r.accept(dict(chunk(3, 0, session="b"), origin_id=2), 3)
        self.assertNotIn("global", r.data)
        self.assertFalse(r.accept(chunk(4, 1, session="b"), 4))
        r.expire(12)
        self.assertIsNone(r.last_rx)

    def test_vehicle_filter(self):
        receiver = Receiver()
        self.assertFalse(receiver.accept(dict(chunk(1, 0), vehicle="OMO0008"), 0))
        self.assertIsNone(receiver.session)
        receiver.accept(chunk(1, 0), 0)
        self.assertEqual(receiver.session, "a")

    def test_latest_pose(self):
        r = Receiver()
        msg = dict(chunk(2, 0), type="pose", xyz=[1, 2, 3], xyzw=[0, 0, 0, 1], yaw_rad=0)
        self.assertTrue(r.accept(msg, 0))
        self.assertFalse(r.accept(dict(msg, seq=1), .1))
        self.assertFalse(r.accept(dict(msg, seq=3, frame="motion_odom"), .2))
        r.expire(.6)
        self.assertNotIn("pose", r.data)


if __name__ == "__main__":
    unittest.main()
