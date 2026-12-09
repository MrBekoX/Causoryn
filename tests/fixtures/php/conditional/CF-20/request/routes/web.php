<?php

use App\Http\Controllers\HomeController;
use App\Legacy\InvokeController;
use App\Legacy\PhotoController;
use App\Legacy\GroupController;
use App\Legacy\Plain;
use Illuminate\Support\Facades\Route;

if (! class_exists('App\Legacy\InvokeController')) {
    require __DIR__.'/../app/Legacy/InvokeController.php';
}
if (! defined('PHOTO_BOOTED')) {
    require_once __DIR__.'/../app/Legacy/PhotoController.php';
}
if (getenv('LEGACY_GROUP') !== false) {
    require __DIR__.'/../app/Legacy/GroupController.php';
}
require __DIR__.'/../app/Legacy/Plain.php';
require __DIR__.'/auth.php';

Route::get('/', [HomeController::class, 'index']);
Route::get('/invoke', InvokeController::class);
Route::resource('photos', PhotoController::class)->only(['index', 'show']);
Route::controller(GroupController::class)->group(function () {
    Route::get('/g', 'show');
});
Route::get('/plain', [Plain::class, 'show']);
