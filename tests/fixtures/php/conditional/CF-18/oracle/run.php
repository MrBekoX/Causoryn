<?php
// the action [LegacyController::class, 'show'] is resolved by the class name when the route runs
require __DIR__ . '/other.php';
if (! defined('LEGACY_BOOTED')) {
    require __DIR__ . '/../request/app/Legacy/LegacyController.php';
}
$action = [App\Legacy\LegacyController::class, 'show'];
echo (new $action[0])->{$action[1]}(), "\n";
