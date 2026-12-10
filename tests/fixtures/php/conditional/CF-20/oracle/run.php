<?php
// the routes file of the request, with the values that the other copy has already made true
require __DIR__ . '/other.php';
if (! class_exists('App\\Legacy\\InvokeController')) {
    require __DIR__ . '/../request/app/Legacy/InvokeController.php';
}
if (! defined('PHOTO_BOOTED')) {
    require_once __DIR__ . '/../request/app/Legacy/PhotoController.php';
}
if (getenv('LEGACY_GROUP') !== false) {
    require __DIR__ . '/../request/app/Legacy/GroupController.php';
}
require __DIR__ . '/../request/app/Legacy/Plain.php';
foreach (['InvokeController', 'PhotoController', 'GroupController', 'Plain'] as $name) {
    $class = new ReflectionClass('App\\Legacy\\' . $name);
    echo $name, ' is declared in ', basename($class->getFileName()), "\n";
}
