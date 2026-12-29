import json
from math import pi, sqrt
from unittest import TestCase

from pero_geometry import Arc, Band, Circle, Line, Pocket, Scene


def blank():
    s = Scene("Проба", module_id="lab")
    s.material("board", "Плита", "#BA9274")
    s.material("edge", "Кромка", "#946342")
    return s


def square(s, **kw):
    return s.panel("q", "Квадрат", "board",
                   **(dict(plane="xy", origin=(0, 0, 0), width=100, height=100, thickness=12) | kw))


class Geometry(TestCase):
    def test_edit_moves_arc_and_pocket_in_translated_xz_plane(self):
        for r in (60, 110):
            s = blank()
            path = [Line((0, 0), (2*r, 0)), Line((2*r, 0), (2*r, 40)),
                    Arc((2*r, 40), (0, 40), (r, 40)), Line((0, 40), (0, 0))]
            s.panel("cap", "Панель", "board", plane="xz", origin=(-60, 45, 20),
                    width=2*r, height=40+r, thickness=16, outline=path,
                    openings=[Circle((24, 20), 4)], pockets=[Pocket((r, 20+r), 6, 9)],
                    edges=[Band(2, "edge", 0.5, 22)])
            model = s.build()
            body = model.bodies["cap"]
            expected = 16*(2*r*40 + pi*r**2/2 - pi*4**2) - pi*3**2*9
            self.assertAlmostEqual(body.Volume(), expected, places=5)
            self.assertTrue(body.isInside((r-60, 51, 40+r)))
            self.assertFalse(body.isInside((r-60, 53, 40+r)))
            self.assertFalse(body.isInside((-36, 46, 40)))
            panel, = json.loads(json.dumps(model.scene, allow_nan=False))["panels"]
            self.assertEqual(panel["id"], "cap")
            self.assertEqual(panel["edges"][0]["segmentIndex"], 2)
            self.assertEqual(panel["contours"][0][2]["center"], [r, 40])
            self.assertEqual(panel["contours"][1][0]["radius"], 4)
            self.assertEqual(panel["holes"][0]["center"], [r, 20+r])
            self.assertEqual(panel["max"], [2*r-60, 61, 60+r])

    def test_reversed_semicircle_and_inner_band(self):
        s = blank()
        square(s, height=50, outline=[Arc((0, 0), (100, 0), (50, 0), clockwise=True),
                                     Line((100, 0), (0, 0))],
               openings=[Circle((50, 20), 8)], edges=[Band(0, "edge", 1, contour=1)])
        m = s.build()
        self.assertAlmostEqual(m.bodies["q"].Volume(), pi*(50**2/2 - 8**2)*12, places=5)
        self.assertEqual(m.scene["panels"][0]["edges"][0]["contourIndex"], 1)

    def test_planes_min_side_and_through(self):
        for plane, point, back in [("xy", (12, 23, 5), (12, 23, 9)),
                                   ("xz", (12, 4, 24), (12, 8, 24)),
                                   ("yz", (3, 13, 24), (7, 13, 24))]:
            s = blank()
            square(s, plane=plane, origin=(2, 3, 4),
                   pockets=[Pocket((10, 20), 4, 3, "min"), Pocket((80, 80), 6, 12)])
            m = s.build()
            self.assertFalse(m.bodies["q"].isInside(point))
            self.assertTrue(m.bodies["q"].isInside(back))
            self.assertAlmostEqual(m.bodies["q"].Volume(), 120000 - pi*(4*3+9*12))
            self.assertEqual(len({h["name"] for h in m.scene["panels"][0]["holes"]}), 2)

    def test_shallow_arc_keeps_the_declared_circle_center(self):
        s = blank()
        r = 500_000
        center = (50, 100-r)
        path = [Line((0, 0), (100, 0)), Line((100, 0), (100, 100)),
                Arc((100, 100), (0, 100), center), Line((0, 100), (0, 0))]
        square(s, height=100+sqrt(r*r+50**2)-r, outline=path)
        arcs = [e for e in s.build().bodies["q"].Edges() if e.geomType() == "CIRCLE"]
        self.assertEqual(len(arcs), 2)
        for arc in arcs:
            self.assertAlmostEqual(arc.arcCenter().y, center[1], delta=1e-6)

        s.bend("b", "Гиб", "board", center=(0, 0), bottom=0, height=100,
               outer_radius=r, thickness=18, start_degrees=26, arc_degrees=0.02)
        arcs = [e for e in s.build().bodies["b"].Edges() if e.geomType() == "CIRCLE"]
        self.assertEqual(len(arcs), 4)
        for arc in arcs:
            self.assertAlmostEqual(arc.arcCenter().x, 0, delta=1e-6)
            self.assertAlmostEqual(arc.arcCenter().z, 0, delta=1e-6)

    def test_partial_bend_crossing_zero(self):
        s = blank()
        s.bend("b", "Сектор", "board", center=(10, 20), bottom=-10, height=150,
               outer_radius=100, thickness=10, start_degrees=-45, arc_degrees=270)
        m = s.build()
        self.assertAlmostEqual(m.bodies["b"].Volume(), pi*0.75*(100**2-90**2)*150, places=5)
        b = m.scene["panels"][0]
        self.assertAlmostEqual(b["min"][0], -90)
        self.assertAlmostEqual(b["max"][2], 120)
        self.assertAlmostEqual(b["min"][2], 20-100/sqrt(2))

    def test_bad_geometry_rejected_without_adding_a_part(self):
        s = blank()
        for bad in [
            dict(plane="yx"), dict(thickness=0), dict(width=float("nan")), dict(origin=(0, 0)),
            dict(outline=[]), dict(outline=[Line((0, 0), (1, 0)), Line((2, 0), (0, 0))]),
            dict(outline=[Arc((0, 0), (100, 0), (10, 0)), Line((100, 0), (0, 0))]),
            dict(outline=[Arc((0, 0), (100, 0), (50, 0)), Line((100, 0), (0, 0))]),
            dict(outline=[Line((0, 0), (100, 100)), Line((100, 100), (100, 0)),
                          Line((100, 0), (0, 100)), Line((0, 100), (0, 0))]),
            dict(pockets=[Pocket((5, 5), 10, 4)]), dict(pockets=[Pocket((50, 50), 0, 4)]),
            dict(pockets=[Pocket((50, 50), 2, 13)]), dict(pockets=[Pocket((50, 50), 4, 5, "x")]),
            dict(pockets=[Pocket((10, 10), 8, 4), Pocket((17, 10), 6, 5)]),
            dict(openings=[Circle((50, 50), 15)], pockets=[Pocket((53, 50), 4, 4)]),
            dict(openings=[Circle((101, 10), 3)]), dict(openings=[Circle((10, 10), -2)]),
            dict(edges=[Band(4, "edge", 1)]), dict(edges=[Band(0, "edge", 1, contour=1)]),
            dict(edges=[Band(0, "edge", 1), Band(0, "edge", 1)]),
            dict(edges=[Band(0, "missing", 1)]),
        ]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                square(s, **bad)
        with self.assertRaises(ValueError):
            s.build()
        square(s)
        self.assertEqual(len(s.build().bodies), 1)

    def test_circle_outside_curved_material(self):
        for center in [(90, 90), (69, 69)]:
            with self.assertRaises(ValueError):
                square(blank(), outline=[Line((0, 0), (100, 0)), Arc((100, 0), (0, 100), (0, 0)),
                                         Line((0, 100), (0, 0))], openings=[Circle(center, 4)])

    def test_exporter_rejects_non_ascii_color_and_degenerate_inner_ring(self):
        with self.assertRaises(ValueError):
            blank().material("bad", "Материал", "#１２３４５６")
        with self.assertRaises(ValueError):
            square(blank(), openings=[Circle((25, 50), 0.05)])

    def test_concave_outline_and_two_bands(self):
        s = blank()
        vertices = [(0, 0), (100, 0), (100, 25), (30, 25), (30, 100), (0, 100)]
        path = [Line(a, b) for a, b in zip(vertices, vertices[1:]+vertices[:1])]
        with self.assertRaises(ValueError):
            square(s, outline=path, pockets=[Pocket((50, 50), 8, 8)])
        square(s, outline=path, pockets=[Pocket((15, 50), 8, 8)],
               edges=[Band(1, "edge", 1), Band(4, "edge", 2)])
        m = s.build()
        self.assertAlmostEqual(m.bodies["q"].Volume(), (100*25+30*75)*12 - pi*16*8)
        self.assertEqual([e["segmentIndex"] for e in m.scene["panels"][0]["edges"]], [1, 4])

    def test_conflicting_band_colors_prevent_export_but_keep_the_bodies(self):
        s = blank()
        s.material("light", "ПВХ", "#EEEEEE")
        s.material("dark", "ПВХ", "#111111")
        square(s, edges=[Band(0, "light", 1)])
        s.panel("second", "Прямоугольник", "board", plane="yz", origin=(140, 0, 0),
                width=60, height=30, thickness=12, edges=[Band(1, "dark", 1)])
        m = s.build()
        self.assertAlmostEqual(m.bodies["second"].Volume(), 60*30*12)
        with self.assertRaisesRegex(ValueError, "ПВХ.*light.*dark"):
            json.dumps(m.scene)

    def test_only_used_bands_with_different_rgb_conflict(self):
        s = blank()
        s.material("alias", "Кромка", "#946342")
        s.material("unused", "Кромка", "#222222")
        s.material("other", "Другой цвет", "#222222")
        square(s, edges=[Band(0, "edge", 1), Band(1, "alias", 2), Band(2, "other", 1)])
        edges = s.build().scene["panels"][0]["edges"]
        self.assertEqual([e["materialId"] for e in edges], ["edge", "alias", "other"])

    def test_bad_bend_and_references(self):
        s = blank()
        for thickness, angle in [(100, 90), (0, 90), (5, 360), (5, -12)]:
            with self.assertRaises(ValueError):
                s.bend("b", "Гиб", "board", center=(0, 0), bottom=0, height=100, outer_radius=100,
                       thickness=thickness, start_degrees=0, arc_degrees=angle)
        with self.assertRaises(ValueError):
            s.material("board", "Повтор", "#FFFFFF")
        with self.assertRaises(ValueError):
            s.material("new", "Цвет", "#XYZ123")
        square(s)
        with self.assertRaises(ValueError):
            square(s)

    def test_build_keeps_bodies_and_export_data_isolated_between_revisions(self):
        s = blank()
        square(s)
        m = s.build()
        m.scene["panels"][0]["max"][0] = 50
        m.bodies["q"].move((30, 0, 0))
        rebuilt = s.build()
        self.assertEqual(rebuilt.scene["panels"][0]["max"][0], 100)
        self.assertAlmostEqual(rebuilt.bodies["q"].BoundingBox().xmax, 100)