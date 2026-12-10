<?php

require 'lib/a.php';
include_once __DIR__ . '/../lib/b.php';
require_once("lib/c.php");
require dirname(__DIR__) . '/lib/d.php';
include __DIR__ . '/inner/e.php';
require $path;
require __DIR__ . "/{$name}.php";
include 'vendor/autoload.php';
