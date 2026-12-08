<?php

use App\Http\Controllers\PhotoCommentController;
use Illuminate\Support\Facades\Route;

Route::get('/health', [PhotoCommentController::class, 'show']);
