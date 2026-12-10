<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\PhotoController;

Route::apiResource('photos', PhotoController::class);
Route::resource('albums', PhotoController::class)->only(['index', 'show']);
Route::resource('tags', PhotoController::class)->except(['destroy']);
Route::resources(['a' => PhotoController::class]);
