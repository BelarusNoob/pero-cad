"""Сверка двух редакций выдвижного узла на точных телах и в передаваемой сцене."""
from copy import deepcopy
from itertools import combinations
from math import pi
from unittest import TestCase

from examples.drawer import SLIDE, build, scene_for_export
from pero_geometry import Scene
from pero_geometry.motion import Slide


MOVING = {"side-left", "side-right", "front", "back", "bottom", "face", "knob"}
FIXED = {"support-left", "support-right"}


class DrawerTest(TestCase):
    def test_width_edit_preserves_ids_datums_and_contacts(self):
        before = build(500)
        unchanged = {p["id"]: p for p in before.scene["panels"]}
        for width, model in ((500, before), (680, build(680))):
            with self.subTest(width=width):
                bodies = model.bodies
                self.assertEqual(set(bodies), MOVING | FIXED)
                for panel in model.scene["panels"]:
                    if panel["id"] in {"support-left", "side-left"}:
                        self.assertEqual(panel, unchanged[panel["id"]])
                self.assertAlmostEqual(bodies["bottom"].Volume(), (width-61)*8*400)
                for side in ("left", "right"):
                    support, wall = bodies["support-"+side], bodies["side-"+side]
                    self.assertAlmostEqual(support.distance(wall), 12.5)
                    self.assertAlmostEqual(support.distance(bodies["face"]), 2)
                    for other in ("front", "back"):
                        self.assertAlmostEqual(wall.distance(bodies[other]), 0)
                for wall in ("front", "back", "side-left", "side-right"):
                    self.assertAlmostEqual(bodies["bottom"].distance(bodies[wall]), 0)
                front, face = bodies["front"], bodies["face"]
                self.assertAlmostEqual(front.distance(face), 0)
                contact = (front.Area()+face.Area()-front.fuse(face).Area())/2
                self.assertAlmostEqual(contact, (width-93)*120 - pi*2.5**2, places=4)
                for a, b in combinations(bodies, 2):
                    self.assertAlmostEqual(bodies[a].intersect(bodies[b]).Volume(), 0, msg=(a, b))

    def test_bores_follow_face_and_turned_handle(self):
        # Интеграл πr² по ножке, галтели R4 и ободу R5 за вычетом глухого отверстия.
        stem = 7**2 * 16
        fillet = 11**2 * 4 + 128/3 - 88*pi
        rim = 14**2 * 10 + 500/3 + 350*pi
        expected = pi * (stem + fillet + rim - 2**2 * 12)
        for width in (500, 680):
            with self.subTest(width=width):
                bodies = build(width).bodies
                x, knob = width/2, bodies["knob"]
                self.assertAlmostEqual(knob.Volume(), expected, places=4)
                self.assertAlmostEqual(knob.distance(bodies["face"]), 0)
                self.assertAlmostEqual(knob.BoundingBox().zmin, -50, delta=1e-6)
                self.assertAlmostEqual(knob.BoundingBox().xmax, x+19, delta=1e-6)
                self.assertFalse(knob.isInside((x, 100, -31)))
                self.assertTrue(knob.isInside((x, 100, -33)))
                self.assertTrue(knob.isInside((x+2.1, 100, -21)))
                for part, z in (("face", -10), ("front", 5)):
                    self.assertFalse(bodies[part].isInside((x+2.4, 100, z)))
                    self.assertTrue(bodies[part].isInside((x+2.6, 100, z)))
                    if width == 680:
                        self.assertTrue(bodies[part].isInside((250, 100, z)))

    def test_motion_export_preserves_original_and_moves_whole_box(self):
        for width in (500, 680):
            model = build(width)
            original = deepcopy(model.scene)
            scene = scene_for_export(model)
            self.assertEqual(model.scene, original)
            self.assertTrue(scene["explicitGroupFrames"])
            group, = scene["groups"]
            self.assertEqual(group["id"], "slide")
            self.assertEqual(group["moduleId"], "drawer")
            self.assertEqual(group["linearMotion"], {
                "origin": [width/2, 100, -20], "delta": [0, 0, -350],
            })
            records = scene["panels"] + scene["solids"]
            self.assertEqual({p["id"] for p in records if p.get("groupId") == "slide"}, MOVING)
            self.assertEqual({p["id"] for p in records if "groupId" not in p}, FIXED)
            centers = {key: body.Center() for key, body in model.bodies.items()}
            for fraction in (0, 0.5, 1):
                posed = SLIDE.pose(model.bodies, fraction)
                for key, center in centers.items():
                    delta = posed[key].Center() - center
                    self.assertAlmostEqual(delta.x, 0)
                    self.assertAlmostEqual(delta.y, 0)
                    self.assertAlmostEqual(delta.z, -350*fraction if key in MOVING else 0)
                    self.assertAlmostEqual(model.bodies[key].Center().z, center.z)

    def test_full_stroke_bounds_follow_clearance_and_obstruction_between_poses(self):
        for gap in (12.5, 1.5):
            bodies = build(500, clearance=gap).bodies
            bounds = SLIDE.clearance_bounds(bodies)
            self.assertEqual(len(bounds), len(MOVING)*len(FIXED))
            self.assertAlmostEqual(min(bounds.values()), min(gap, 2))
            self.assertAlmostEqual(bounds["side-right", "support-right"], gap)

        # Узкая планка сбоку задевает фасад, но свободна в начале, середине и конце.
        s = Scene("Контрольная планка")
        s.material("wood", "Дерево", "#ABCDEF")
        s.panel("stop", "Планка", "wood", plane="xy", origin=(4, 40, -110),
                width=10, height=75, thickness=3)
        bodies = build(500).bodies | s.build().bodies
        for fraction in (0, 0.5, 1):
            posed = SLIDE.pose(bodies, fraction)
            self.assertGreater(min(posed[k].distance(posed["stop"]) for k in MOVING), 0)
        self.assertEqual(SLIDE.clearance_bounds(bodies)["face", "stop"], 0)
        posed = SLIDE.pose(bodies, 100/350)
        self.assertAlmostEqual(posed["face"].intersect(posed["stop"]).Volume(), 10*75*3)
        bodies["stop"] = bodies["stop"].translate((-16, 0, 0))
        self.assertAlmostEqual(SLIDE.clearance_bounds(bodies)["face", "stop"], 4)

    def test_invalid_dimensions_membership_and_stroke_are_rejected(self):
        for width, gap in ((93, 12.5), (500, 0), (500, -1), (500, float("nan"))):
            with self.assertRaises(ValueError):
                build(width, clearance=gap)
        model = build(500)
        for fraction in (-0.1, 1.1, float("nan")):
            with self.assertRaises(ValueError):
                SLIDE.pose(model.bodies, fraction)
        for ids, offset in (((), (0, 0, 1)), (("face", "face"), (0, 0, 1)),
                            (("face",), (0, 0, 0)), (("face",), (0, 0, float("inf")))):
            with self.assertRaises(ValueError):
                Slide(ids, offset)
        del model.bodies["knob"]
        with self.assertRaises(ValueError):
            SLIDE.clearance_bounds(model.bodies)
        model.scene["solids"].clear()
        with self.assertRaises(ValueError):
            scene_for_export(model)

    def test_export_rejects_stale_membership(self):
        for key, field, value in (("support-left", "groupId", "slide"),
                                  ("side-left", "groupId", "old-slide"),
                                  ("support-right", "moduleId", "elsewhere")):
            model = build(500)
            part = next(p for p in model.scene["panels"] if p["id"] == key)
            part[field] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                scene_for_export(model)
        model = build(500)
        model.scene["groups"] = [{"id": "stale"}]
        with self.assertRaises(ValueError):
            scene_for_export(model)
