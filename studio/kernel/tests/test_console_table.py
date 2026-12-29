"""Испытание двух редакций консоли. Тела и привязки проверяются раздельно."""
from itertools import combinations
from math import pi, sqrt
from unittest import TestCase

from examples.console_table import SLIDE, build, construct


MOVING = {"drawer-left", "drawer-right", "drawer-back", "drawer-front", "drawer-bottom",
          "face", "knob"}
LEGS = {f"leg-{row}-{side}" for row in ("front", "back") for side in ("left", "right")}
FIXED = LEGS | {"top", "base", "back", "wing-left", "wing-right", "bend-left", "bend-right",
                "side-left", "side-right", "divider-left", "divider-right"}


class ConsoleTest(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.models = {w: construct(w) for w in (1100, 1300)}

    def test_revision_and_group(self):
        previous = None
        for width, model in self.models.items():
            document = build(width)
            group, = document["groups"]
            self.assertTrue(document["explicitGroupFrames"])
            self.assertEqual(group["id"], "slide")
            self.assertEqual(group["moduleId"], "console")
            self.assertEqual(group["linearMotion"],
                             dict(origin=[width/2, 648, 8], delta=[0, 0, -300]))
            records = document["panels"] + document["solids"]
            by_id = {p["id"]: p for p in records}
            self.assertEqual(len(records), len(by_id))
            self.assertEqual(set(by_id), FIXED | MOVING)
            self.assertEqual(set(by_id), set(model.bodies))
            self.assertEqual({p["id"] for p in records if p.get("groupId") == "slide"}, MOVING)
            self.assertEqual({p["id"] for p in records if "groupId" not in p}, FIXED)
            if previous:
                for key in ("wing-left", "bend-left", "leg-front-left", "side-left", "drawer-left"):
                    self.assertEqual(by_id[key], previous[key])
                for key in ("wing-right", "bend-right", "leg-back-right", "drawer-right"):
                    self.assertAlmostEqual(by_id[key]["min"][0]-previous[key]["min"][0], 200,
                                           delta=1e-6)
                self.assertEqual(by_id["knob"]["geometry"], previous["knob"]["geometry"])
            previous = by_id

    def test_envelope_and_contact(self):
        for width, model in self.models.items():
            bodies = model.bodies
            bounds = [b.BoundingBox() for b in bodies.values()]
            for axis, low, high in (("x", 0, width), ("y", 0, 750), ("z", -22, 420)):
                self.assertAlmostEqual(min(getattr(b, axis+"min") for b in bounds), low, delta=1e-6)
                self.assertAlmostEqual(max(getattr(b, axis+"max") for b in bounds), high, delta=1e-6)
            for a, b in combinations(bodies, 2):
                self.assertAlmostEqual(bodies[a].intersect(bodies[b]).Volume(), 0, msg=(a, b))
            for leg in LEGS:
                self.assertAlmostEqual(bodies[leg].distance(bodies["base"]), 0)
                self.assertAlmostEqual(bodies[leg].BoundingBox().ymin, 0, delta=1e-6)
                self.assertAlmostEqual(bodies[leg].BoundingBox().ymax, 550, delta=1e-6)
                axis = bodies[leg].Center()
                self.assertFalse(bodies[leg].isInside((axis.x+18, 30, axis.z)))
                self.assertTrue(bodies[leg].isInside((axis.x+18, 510, axis.z)))
            for wall in FIXED - LEGS - {"base", "top"}:
                for support in ("base", "top"):
                    self.assertAlmostEqual(bodies[wall].distance(bodies[support]), 0, msg=wall)
            for side in ("left", "right"):
                bend = bodies["bend-"+side]
                for key in ("wing-", "side-"):
                    wall = bodies[key+side]
                    area = (wall.Area()+bend.Area()-wall.fuse(bend).Area())/2
                    self.assertAlmostEqual(area, 18*160, places=4)

    def test_full_slide_and_aligned_openings(self):
        for width, model in self.models.items():
            limits = SLIDE.clearance_bounds(model.bodies)
            self.assertEqual(len(limits), len(MOVING)*len(FIXED))
            self.assertAlmostEqual(min(limits.values()), 3)
            for side in ("left", "right"):
                self.assertAlmostEqual(limits["drawer-"+side, "divider-"+side], 12.5)
                self.assertAlmostEqual(limits["face", "wing-"+side], 3)
            for t in (0, 0.5, 1):
                posed = SLIDE.pose(model.bodies, t)
                for key, body in posed.items():
                    displacement = body.Center() - model.bodies[key].Center()
                    self.assertAlmostEqual(displacement.x, 0)
                    self.assertAlmostEqual(displacement.y, 0)
                    self.assertAlmostEqual(displacement.z, -300*t if key in MOVING else 0)
                for part, z in (("face", 18), ("drawer-front", 31), ("knob", 3)):
                    self.assertFalse(posed[part].isInside((width/2, 648, z-300*t)))
                    self.assertTrue(posed[part].isInside((width/2+3, 648, z-300*t)))
                self.assertAlmostEqual(posed["knob"].distance(posed["face"]), 0)
                self.assertAlmostEqual(posed["face"].distance(posed["drawer-front"]), 0)
                for side in ("left", "right", "front", "back"):
                    self.assertAlmostEqual(posed["drawer-bottom"].distance(posed["drawer-"+side]), 0)

    def test_rounding_edges_and_hidden_operations(self):
        for width, model in self.models.items():
            parts = {p["id"]: p for p in model.scene["panels"]}
            top = model.bodies["top"]
            area = width*420 - 2*100**2*(1-pi/4)
            self.assertAlmostEqual(top.Volume(), area*22-pi*10**2*8, places=4)
            self.assertFalse(top.isInside((width/2, 730, 375)))
            self.assertTrue(top.isInside((width/2, 738, 375)))
            for key, radius in (("top", 100), ("base", 96)):
                outer = parts[key]["contours"][0]
                edges = {e["segmentIndex"] for e in parts[key]["edges"]}
                arcs = [s for i, s in enumerate(outer) if i in edges and s["type"] == "arc"]
                self.assertEqual(len(arcs), 2)
                self.assertEqual({a["center"][0] for a in arcs}, {radius, width-200+radius})
            left = parts["side-left"]
            self.assertEqual(left["frame"]["rotation"], [0.5]*4)
            hole, = left["holes"]
            self.assertEqual(hole["center"], [128, 90])
            self.assertEqual(hole["face"], "max")
            self.assertFalse(model.bodies["side-left"].isInside((24, 696, 190)))
            self.assertTrue(model.bodies["side-left"].isInside((18, 696, 190)))
            for key in ("bend-left", "bend-right"):
                cut, = parts[key]["holes"]
                self.assertEqual(cut["face"], "max")
                self.assertAlmostEqual(cut["center"][0], 92*pi/4)
                self.assertEqual(cut["center"][1], 110)
                self.assertEqual((cut["diameter"], cut["depth"]), (12, 6))
                for radius, expected in ((76, False), (82, True)):
                    z = 100-radius/sqrt(2)
                    x = z if key == "bend-left" else width-z
                    self.assertEqual(model.bodies[key].isInside((x, 678, z)), expected)

    def test_too_narrow_for_box_or_invalid(self):
        for width in (650, -1, True, float("nan")):
            with self.assertRaises(ValueError):
                build(width)
