<?php
namespace App\Legacy;

define('PHOTO_BOOTED', true);

class InvokeController { public function __invoke() { return 'other invoke'; } }
class PhotoController { public function index() { return 'other photos'; } public function show($p) { return 'other photo'; } }
class GroupController { public function show() { return 'other group'; } }
