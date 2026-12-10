<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\ProfileController;

Route::singleton('profile', ProfileController::class);
