"""Испытание двух редакций без запуска БАЗИСа и без входных данных заказчика."""
from math import hypot, pi, sqrt
from unittest import TestCase

from examples.corner import build


class CornerTest(TestCase):
    def test_radius_moves_the_pocket_and_preserves_fixed_opening(self):
        for r in (300, 360):
            with self.subTest(radius=r):
                model = build(r)
                self.assertEqual(set(model.bodies), {"shelf", "bend", "return"})
                panel, bend, end = [model.bodies[k] for k in ("shelf", "bend", "return")]
                self.assertAlmostEqual(panel.distance(bend), 2)
                self.assertAlmostEqual(end.distance(bend), 0)
                contact = (bend.Area() + end.Area() - bend.fuse(end).Area()) / 2
                self.assertAlmostEqual(contact, 6480, places=4)
                self.assertAlmostEqual(panel.Volume(), pi*((r*r/4-16**2)*18-4**2*10), places=4)
                self.assertFalse(panel.isInside((215, 187, 10)))
                offset = (r - 40) / sqrt(2)
                self.assertTrue(panel.isInside((130+offset, 192, -80+offset)))
                self.assertFalse(panel.isInside((130+offset, 194, -80+offset)))
                if r == 360:
                    old = 260 / sqrt(2)
                    self.assertTrue(panel.isInside((130+old, 194, -80+old)))
                root = model.scene["panels"][0]
                self.assertEqual(root["edges"][0]["segmentIndex"], 1)
                self.assertAlmostEqual(hypot(*root["holes"][0]["center"]), r-40)
