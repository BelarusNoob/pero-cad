from math import dist
from unittest import TestCase

from examples.machining import build


class MachiningTest(TestCase):
    def test_scaled_mirrored_panel_and_bend_are_still_independent(self):
        for size in (1, 2):
            model = build(size)
            face, arc = model.bodies["face"], model.bodies["round"]
            self.assertGreater(face.distance(arc), 40)
            # Правую панель повернули так, что рабочая сторона смотрит в +X.
            center = (416, 5 + size * 60, 7 + size * 35)
            self.assertFalse(face.isInside((415, *center[1:])))
            self.assertTrue(face.isInside((405, *center[1:])))
            self.assertAlmostEqual(dist(center, (416, 5, 7)), size * (60**2 + 35**2)**0.5)
            self.assertFalse(arc.isInside((105, 70, 20)))
            self.assertTrue(arc.isInside((103, 70, 20)))
            self.assertFalse(arc.isInside((101, 110, 20)))
            self.assertTrue(arc.isInside((103, 110, 20)))
