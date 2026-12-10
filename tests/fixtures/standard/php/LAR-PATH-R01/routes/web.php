<?php

use App\Http\Controllers\PhotoController;
use App\Http\Controllers\PostController;
use Illuminate\Support\Facades\Route;

Route::get('/photos', [PhotoController::class, 'index']);
Route::get('/photos', [PostController::class, 'index']);

Route::resource('posts', PostController::class);
Route::get('/posts/{post}', [PhotoController::class, 'show']);

Route::get('/api/health', [PhotoController::class, 'index']);
Route::get('/up', [PostController::class, 'show']);

require __DIR__.'/auth.php';
