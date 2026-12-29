from unittest import TestCase
from pero_geometry import Scene
from pero_geometry.motion import Slide


class SlidingGroups(TestCase):
    def setUp(self):
        scene = Scene("Стойка", module_id="rack")
        scene.material("board", "Панель", "#EAE0BD")
        for i in range(3):
            scene.panel(f"tray{i}", "Полка", "board", plane="xz", origin=(0, 100*i, 0),
                        width=360, height=300, thickness=18)
        self.model = scene.build()

    def test_two_independent_slides_do_not_reassign_the_fixed_shelf(self):
        first = Slide(("tray0",), (0, 0, -180))
        second = Slide(("tray2",), (75, 0, 0))
        one = first.attach(self.model.scene, "bottom", "Нижняя", origin=(130, 9, 0))
        two = second.attach(one, "top", "Верхняя", origin=(0, 209, 30))
        self.assertNotIn("groups", self.model.scene)
        self.assertEqual(len(one["groups"]), 1)
        self.assertEqual([p.get("groupId") for p in two["panels"]], ["bottom", None, "top"])
        self.assertEqual(two["groups"][1]["linearMotion"]["delta"], [75, 0, 0])
        self.assertEqual(two["groups"][0]["linearMotion"]["origin"], [130, 9, 0])
        with self.assertRaises(ValueError):
            first.attach(one, "next", "Другое движение", origin=(0, 0, 0))
        with self.assertRaises(ValueError):
            second.attach(one, "bottom", "Повторный код", origin=(0, 0, 0))
