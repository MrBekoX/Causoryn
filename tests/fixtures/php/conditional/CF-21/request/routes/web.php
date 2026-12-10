<?php

use App\Http\Controllers\DeepController;
use App\Http\Controllers\GuardedController;
use App\Http\Controllers\InlineController;
use App\Http\Controllers\OverrideController;
use App\Http\Controllers\SolidController;
use App\Http\Controllers\SolidTraitController;
use App\Http\Controllers\TraitController;
use Illuminate\Support\Facades\Route;

if (! class_exists('App\Support\BaseController')) {
    require __DIR__.'/../app/Support/BaseController.php';
}
if (! trait_exists('App\Support\Greets')) {
    require __DIR__.'/../app/Support/Greets.php';
}
require __DIR__.'/../app/Support/SolidBase.php';
require __DIR__.'/../app/Support/SolidGreets.php';
require __DIR__.'/../app/Support/InlineBase.php';

Route::get('/guarded', [GuardedController::class, 'index']);
Route::get('/override', [OverrideController::class, 'index']);
Route::get('/deep', [DeepController::class, 'index']);
Route::get('/trait', [TraitController::class, 'show']);
Route::get('/inline', [InlineController::class, 'index']);
Route::get('/solid', [SolidController::class, 'index']);
Route::get('/solid-trait', [SolidTraitController::class, 'show']);
