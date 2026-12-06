import hashlib
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from scripts.package import build, parse_tag


class PackageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.source = self.root / "extensions" / "example"
        self.source.mkdir(parents=True)
        (self.source / "manifest.json").write_text(json.dumps({"manifest_version": 3, "version": "1.0.0"}))
        (self.source / "worker.js").write_text("// example")
        self.listing = self.root / "scripts" / "packages" / "example.txt"
        self.listing.parent.mkdir(parents=True)
        self.listing.write_text("worker.js\nmanifest.json\n")

    def test_archive_contents_and_digest(self):
        (self.source / "scratch.txt").write_text("local note")
        archive = build(self.root, "example", "1.0.0")
        original = archive.read_bytes()
        with zipfile.ZipFile(archive) as package:
            self.assertIsNone(package.testzip())
            self.assertEqual(package.namelist(), ["manifest.json", "worker.js"])
            self.assertEqual(package.read("worker.js"), b"// example")
        self.assertEqual(
            archive.with_suffix(".zip.sha256").read_text(),
            f"{hashlib.sha256(original).hexdigest()}  example-1.0.0.zip\n",
        )
        self.listing.write_text("manifest.json\nworker.js\n")
        self.assertEqual(build(self.root, "example").read_bytes(), original)

    def test_release_identity(self):
        self.assertEqual(parse_tag("tab-shelf-v1.0.0"), ("tab-shelf", "1.0.0"))
        for tag in ("v1.0.0", "../example-v2", "example-v1.0.0-rc1"):
            with self.subTest(tag=tag), self.assertRaises(ValueError):
                parse_tag(tag)
        with self.assertRaises(ValueError):
            build(self.root, "example", "2.0.0")

    def test_invalid_sources(self):
        external = self.root / "outside.js"
        external.write_text("// outside")
        (self.source / "linked.js").symlink_to(external)
        (self.source / "nested").symlink_to(self.root, target_is_directory=True)
        for name in ("../outside.js", "nested/outside.js", "linked.js", "missing.js", ".env", "key.pem", "manifest.json"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.listing.write_text(f"manifest.json\n{name}\n")
                build(self.root, "example")

    def test_unlisted_entry_point(self):
        manifest = {"manifest_version": 3, "version": "1", "action": {"default_popup": "popup.html"}}
        (self.source / "manifest.json").write_text(json.dumps(manifest))
        (self.source / "popup.html").write_text("<!doctype html>")
        with self.assertRaisesRegex(ValueError, "popup.html"):
            build(self.root, "example")
