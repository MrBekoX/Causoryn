<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::fallback([UserController::class, 'index']);
