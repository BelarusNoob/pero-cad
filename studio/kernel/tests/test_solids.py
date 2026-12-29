from math import pi, sqrt
from unittest import TestCase

from pero_geometry import Arc, Line, Scene, Turned


def build(profile, **kwargs):
    scene = Scene("Точение")
    scene.material("oak", "Дуб", "#B99274")
    scene.solid(Turned("pull", "Ручка", "oak", profile=profile, **kwargs))
    return scene.build()


class TurnedTest(TestCase):
    def test_unknown_solid_is_not_a_turned_profile(self):
        with self.assertRaisesRegex(ValueError, "форм"):
            Scene("Проба").solid(object())

    def test_rejects_arc_across_axis_even_when_end_radii_are_positive(self):
        profile = [
            Line((1, 0), (4, 0)), Line((4, 0), (4, 4)), Line((4, 4), (1, 4)),
            Arc((1, 4), (1, 0), (1, 2)),
        ]
        with self.assertRaisesRegex(ValueError, "ось"):
            build(profile)

    def test_round_head_and_stem_turned_along_world_x(self):
        profile = [
            Line((0, 0), (4, 0)), Line((4, 0), (4, 10)), Line((4, 10), (10, 10)),
            Arc((10, 10), (10, 18), (10, 14)), Line((10, 18), (0, 18)), Line((0, 18), (0, 0)),
        ]
        model = build(profile, origin=(20, 30, 40), rotation=(0, sqrt(0.5), 0, sqrt(0.5)))
        body = model.bodies["pull"]
        self.assertAlmostEqual(body.Volume(), pi*(160+800+160*pi+256/3), places=5)
        self.assertFalse(body.isInside((25, 35, 40)))
        self.assertTrue(body.isInside((34, 43, 40)))
        self.assertFalse(body.isInside((31, 43, 40)))
        solid, = model.scene["solids"]
        self.assertEqual(solid["id"], "pull")
        self.assertEqual(solid["geometry"]["kind"], "turned")
        self.assertEqual(solid["geometry"]["profile"][3], dict(
            type="arc", start=[10, 10], end=[10, 18], center=[10, 14], clockwise=False))
        for value, expected in zip(solid["min"]+solid["max"], [20, 16, 26, 38, 44, 54]):
            self.assertAlmostEqual(value, expected, delta=1e-6)
