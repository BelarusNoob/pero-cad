import math
import unittest

from pero_geometry import Hinge, Scene, Slide
from pero_geometry.placement import bounds


def parts():
    s = Scene("Комплект")
    s.material("oak", "Дуб", "#BB9966")
    for key, x, z, width in [("door", 100, 0, 400), ("grip", 460, -24, 20), ("slide", 600, 0, 300)]:
        s.panel(key, key, "oak", plane="xy", origin=(x, 12, z),
                width=width, height=180, thickness=18)
    return s.build()


class DoorTest(unittest.TestCase):
    def test_move_members_about_world_line(self):
        m = parts()
        h = Hinge(("door", "grip"), (100, 12, 0), (0, 2, 0), 90)
        moved = h.pose(m.bodies, 1)
        low, high = bounds(moved["door"])
        self.assertAlmostEqual(low[0], 100)
        self.assertAlmostEqual(low[2], -400)
        self.assertAlmostEqual(high[0], 118)
        self.assertAlmostEqual(high[2], 0)
        self.assertAlmostEqual(bounds(moved["grip"])[0][0], 76)
        self.assertEqual(bounds(moved["slide"]), bounds(m.bodies["slide"]))
        self.assertAlmostEqual(bounds(m.bodies["door"])[1][0], 500)
        middle = h.pose(m.bodies, .5)
        self.assertAlmostEqual(bounds(middle["door"])[0][2], -400 / math.sqrt(2))

    def test_combined_group(self):
        m = parts()
        h = Hinge(("door", "grip"), (100, 12, 0), (0, 2, 0), -83.5)
        scene = h.attach(m.scene, "hinge", "Фасад")
        self.assertEqual(scene["groups"][0]["rotationMotion"],
                         {"origin": [100, 12, 0], "axis": [0, 2, 0], "angleDegrees": -83.5})
        self.assertNotIn("groups", m.scene)
        with self.assertRaises(ValueError):
            h.attach(scene, "other", "Вторая")
        combined = Slide(("slide",), (0, 0, -180)).attach(scene, "tray", "Лоток", origin=(600, 12, 0))
        self.assertEqual([p["groupId"] for p in combined["panels"]], ["hinge", "hinge", "tray"])
        self.assertIn("linearMotion", combined["groups"][1])
        self.assertEqual(len(scene["groups"]), 1)

    def test_horizontal_and_invalid_axes(self):
        for axis, degrees in [((0, 0, 0), 90), ((0, 1, 0), 0), ((1, 0, 0), 370),
                              ((1, 0, 0), float("nan")), ((0, 0, 1), .01)]:
            with self.assertRaises(ValueError):
                Hinge(("door",), (0, 0, 0), axis, degrees)
        h = Hinge(("door",), (100, 192, 0), (1, 0, 0), 90)
        self.assertAlmostEqual(bounds(h.pose(parts().bodies, 1)["door"])[0][2], -180)
        with self.assertRaises(ValueError):
            h.pose(parts().bodies, 1.1)
