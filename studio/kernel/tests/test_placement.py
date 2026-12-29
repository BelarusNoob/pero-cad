"""Сверка локальной геометрии, фактического тела и описания для B3D."""
from math import cos, pi, sin, sqrt
from unittest import TestCase

from pero_geometry import Arc, Band, Circle, Line, Pocket, Scene


def blank():
    s = Scene("Узел")
    s.material("board", "Панель", "#938157")
    s.material("band", "Лента", "#827151")
    return s


def placed(s, **kw):
    args = dict(origin=(3, 5, 7), rotation=(0, 0, 0, 1), width=100, height=100, thickness=16)
    s.oriented("p", "Деталь", "board", **(args | kw))


def bent(s, pockets, **kw):
    args = dict(center=(10, 20), bottom=30, outer_radius=100, thickness=16,
                start_degrees=-45, arc_degrees=120, height=180)
    s.bend("b", "Гиб", "board", pockets=pockets, **(args | kw))


class Placement(TestCase):
    def test_scale_mirror_and_rotation_keep_band_and_machining(self):
        s = blank()
        path = [Line((0, 0), (100, 0)), Arc((100, 0), (0, 100), (0, 0)), Line((0, 100), (0, 0))]
        placed(s, rotation=(0.5, 0.5, 0.5, 0.5), scale=2, mirror=True, outline=path,
               openings=[Circle((20, 25), 6)], pockets=[Pocket((40, 35), 8, 10, "max")],
               edges=[Band(1, "band", 1, 23), Band(0, "band", 0.5, 21, contour=1)])
        m = s.build()
        p, = m.scene["panels"]
        self.assertEqual(p["frame"]["width"], 200)
        self.assertEqual(p["frame"]["thickness"], 16)
        arc = p["contours"][0][1]
        self.assertEqual(arc["center"], [200, 0])
        self.assertTrue(arc["clockwise"])
        self.assertEqual(p["contours"][1][0], dict(type="circle", center=[160, 50], radius=6))
        self.assertEqual(p["holes"][0]["center"], [120, 70])
        self.assertEqual(p["holes"][0]["face"], "max")
        self.assertEqual(p["edges"][0]["segmentIndex"], 1)
        self.assertEqual(p["edges"][0]["width"], 23)
        self.assertEqual(p["edges"][1]["thickness"], 0.5)
        body = m.bodies["p"]
        self.assertAlmostEqual(body.Volume(), pi*((10000-36)*16-16*10), places=5)
        # Поворот (u,v,n) в (n,u,v).
        self.assertFalse(body.isInside((11, 165, 57)))
        self.assertTrue(body.isInside((8, 125, 77)))
        self.assertFalse(body.isInside((10, 125, 77)))
        self.assertTrue(body.isInside((11, 195, 160)))
        self.assertFalse(body.isInside((11, 15, 160)))

    def test_oblique_reverse_arc_and_min_face(self):
        s = blank()
        placed(s, height=50, rotation=(0, sin(pi/8), 0, cos(pi/8)), mirror=True,
               outline=[Arc((0, 0), (100, 0), (50, 0), True), Line((100, 0), (0, 0))],
               pockets=[Pocket((70, 20), 8, 5, "min")])
        m = s.build()
        p, = m.scene["panels"]
        self.assertFalse(p["contours"][0][0]["clockwise"])
        self.assertAlmostEqual(p["max"][0], 3+116/sqrt(2))
        self.assertAlmostEqual(p["min"][2], 7-100/sqrt(2))
        for depth, contains in [(4, False), (6, True)]:
            pos = (3+(30+depth)/sqrt(2), 25, 7+(depth-30)/sqrt(2))
            self.assertEqual(m.bodies["p"].isInside(pos), contains)

    def test_scale_is_dimensionless_and_decoupled_from_thickness(self):
        s = blank()
        placed(s, width=200_000, height=500_000, scale=1e-6)
        body = s.build().bodies["p"]
        self.assertAlmostEqual(body.Volume(), 0.2*0.5*16)

    def test_invalid_transforms_and_scaled_machining(self):
        for args in [dict(scale=0), dict(scale=-2), dict(scale=float("nan")), dict(mirror=1),
                     dict(rotation=(0, 0, 0, 0)), dict(rotation=(1, 0, 1, 1)),
                     dict(scale=0.5, openings=[Circle((10, 10), 6)])]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                placed(blank(), **args)

    def test_inner_outer_and_through_pockets_on_the_development(self):
        s = blank()
        pockets = [Pocket((25*pi, 40), 12, 6, "min"), Pocket((25*pi, 80), 12, 8, "max"),
                   Pocket((50*pi, 140), 10, 16, "min")]
        bent(s, pockets)
        m = s.build()
        p, = m.scene["panels"]
        self.assertEqual([h["face"] for h in p["holes"]], ["min", "max", "min"])
        body = m.bodies["b"]
        for v, radius, contains in [(40, 95, False), (40, 93, True),
                                    (80, 91, False), (80, 93, True)]:
            self.assertEqual(body.isInside((10+radius, 30+v, 20)), contains)
        self.assertFalse(body.isInside((10+90/sqrt(2), 170, 20+90/sqrt(2))))
        expected = pi/3*(100**2-84**2)*180 - pi*(36*(6*0.97+8*0.88) + 25*16*0.92)
        self.assertAlmostEqual(body.Volume(1e-8), expected, delta=1e-4)
        # На внутренней пласти край выборки задан углом, а не касательной хордой.
        for u, contains in [(5.9, False), (6.1, True)]:
            pos = (10+85*cos(u/100), 110, 20+85*sin(u/100))
            self.assertEqual(body.isInside(pos), contains)

    def test_invalid_bend_cut_rejected(self):
        for cuts in [[Pocket((5, 10), 10, 4)], [Pocket((207, 10), 8, 4)],
                     [Pocket((20, 179), 8, 4)], [Pocket((40, 20), 6, 17)],
                     [Pocket((15, 40), 8, 6), Pocket((22, 40), 8, 4)]]:
            with self.subTest(cuts=cuts), self.assertRaises(ValueError):
                bent(blank(), cuts)
        with self.assertRaises(ValueError):
            bent(blank(), [], arc_degrees=-90)
